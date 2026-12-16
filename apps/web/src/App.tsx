import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { mergePiiStats, type GoalState, type PendingPrompt, type SSEEvent } from "@rye/shared";
import { rememberChatPii, useChatPii } from "./utils/pii";

import type { AgentRecord, ChatRecord, MessageMeta, RenderMessage } from "./utils/types";
import { chatSaveBody } from "./utils/types";
import { isPermissionPrompt } from "./utils/approval";
import { addPendingCall, startCall, withoutPendingCalls } from "./utils/pendingCalls";
import { applySubagentUpdate, settleSubagents } from "./utils/subagents";
import { onSyncMessage, publish, useSyncRefresh } from "./utils/sync";
import { FIRST_MESSAGE_KEY } from "./utils/setupApi";
import { useSops } from "./contexts/SopContext";
import { useSkills } from "./contexts/SkillContext";
import { useMemories } from "./contexts/MemoryContext";
import { useAgents } from "./contexts/AgentContext";
import { useEnv } from "./contexts/EnvContext";
import Sidebar from "./components/shell/Sidebar";
import { SidebarControlContext, type SidebarControl } from "./components/shell/SidebarButton";
import { useIsMobile } from "./utils/viewport";
import { focusComposerAtEnd } from "./utils/focusComposer";
import ChatSearchModal from "./components/shell/ChatSearch";
import ChatHeader from "./components/chat/ChatHeader";
import MessageList from "./components/chat/MessageList";
import MessageInput from "./components/chat/MessageInput";
import ChatSkeleton from "./components/chat/ChatSkeleton";
import type { QueuedPreview } from "./components/chat/QueuedTray";
import GoalPill from "./components/chat/GoalPill";
import SopPanel from "./components/sops/SopPanel";
import SkillPanel from "./components/skills/SkillPanel";
import MemoryPanel from "./components/memory/MemoryPanel";
import TasksPanel from "./components/tasks/TasksPanel";
import HomeToday from "./components/tasks/HomeToday";
import TaskToasts, { showTaskToast } from "./components/tasks/TaskToasts";
import { TaskSourceContext } from "./components/tasks/addAsTask";
import TaskChatBadge from "./components/tasks/TaskChatBadge";
import BoardDock, { BoardChatBadge } from "./components/board/BoardDock";
import { BoardPickHost, BoardPinContext } from "./components/board/PinToBoard";
import { createBoard } from "./utils/boardsApi";
import { cardLabel, type BoardCard } from "@rye/shared";
import { onRunChatChanged, settleServerRun, useServerRunningChats } from "./utils/tasksApi";
import AgentPanel from "./components/agents/AgentPanel";
import SettingsPanel, { type SettingsTab } from "./components/settings/SettingsPanel";
import { ChatExamples, ChatHero } from "./components/chat/ChatHome";
import ArtifactsPanel, { readArtifactsPinned, rememberArtifactsPinned, useCanPinArtifacts, type ArtifactsDockMotion, type ArtifactsView } from "./components/artifacts/ArtifactsPanel";
import { ArtifactsPanelContext, opensMaximized, type ArtifactItem, type ArtifactsPanelControl } from "./components/artifacts/ArtifactsPanelContext";
import ArtifactViewer from "./components/artifacts/ArtifactViewer";
import { useChatArtifacts } from "./components/artifacts/useChatArtifacts";
import { useKindView } from "./chat/kinds";
import FolderSuggestionToast from "./components/shell/FolderSuggestionToast";
import NotificationNudge from "./components/shell/NotificationNudge";
import QuickChat, { focusQuickChatComposer } from "./components/quick/QuickChat";
import { openQuickChat, QUICK_CHAT_EVENT, type QuickChatDetail } from "./utils/quickChat";
import { useCompanion } from "./utils/companionPrefs";
import { notifyRunEnd, useNotifications } from "./utils/notifications";
import { useChatFolders } from "./components/shell/useChatFolders";
import { MAX_ATTACHMENTS, addAndUpload, readyRefs, refForServer, refKey, refLabel, sentAsPending, type AttachmentRef, type ContextRef, type PendingAttachment } from "./utils/attachments";
import { ADD_CONTEXT_EVENT, type AddContextDetail } from "./utils/contextRefs";
import { reloadBites, setBitesEnv } from "./utils/bitesApi";
import { savedBite } from "./utils/toolLabel";
import { NOTES_PATH, boardPath, notePagePath, PANEL_PATHS, parseAppPath, redirectMovedPath, settingsPath, sopPath, type AppRoute } from "./utils/routes";
import { markNoteOpened } from "./utils/sidebarNotes";
import type { ToolFocus } from "./components/settings/ToolsSection";
import type { VoiceComposerState, VoiceRunObserver } from "./voice/types";
import { matchesShortcut, readShortcut } from "./utils/shortcuts";
import { useChatFind } from "./components/chat/ChatFind";

// Voice mode (voice/VoiceMode.tsx) and everything behind it (voice detection, ONNX Runtime, Kokoro) load on first use.
const VoiceMode = React.lazy(() => import("./voice/VoiceMode"));
// The companion, a capybara or a duck (Settings → Advanced → Companion), loaded only while one is chosen.
const Companion = React.lazy(() => import("./components/fun/Companion"));
// The Notes page and its editor (CodeMirror) load when the page is first opened, so the chat's bundle doesn't carry them.
const NotesPage = React.lazy(() => import("./components/notes/NotesPage"));

const HANDOFF_PROMPT =
  "Write a handoff doc for this conversation as a Markdown file named handoff, so another engineer (or their AI agent) can pick it up cold. " +
  "Make it self-contained: no references to \"above\" or \"earlier\". Include the problem and its impact, the environment and systems involved, " +
  "what was investigated in order, key findings with the exact evidence (queries, log lines, IDs, timestamps, error messages), what was ruled out, " +
  "the current hypothesis and how confident you are, open questions, and next steps with the exact commands or queries to run.";

// ---------------------------------------------------------------------------
// Chat history persistence (server-backed)
// ---------------------------------------------------------------------------

const SYNC_DEBOUNCE_MS = 400;
const ACTIVE_CHAT_STORAGE_KEY = "rye.active-chat-id";

function readActiveChatId(): string | undefined {
  try {
    return window.localStorage.getItem(ACTIVE_CHAT_STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

const DRAFTS_STORAGE_KEY = "rye.drafts";
// Draft key for a new chat that has no id yet.
const NEW_CHAT_DRAFT = "new";
// Draft key for ⌘K's composer (Tab in the search dialog): a new chat of its own, apart from /new's draft. Not kept
// in localStorage.
const SEARCH_COMPOSE_DRAFT = "search-compose";

/**
 * The quick chat (components/quick/QuickChat.tsx): Rye's chat in a floating card, run through the same
 * sendMessage as any chat under this id (runs, drafts, files, references, the queue). It is never in
 * `chats`: upsertChat writes it to `quickChat` instead, so it is neither listed nor saved (and never
 * deleted by absence) until "Save as chat" makes a real chat of it. Its draft isn't kept in localStorage.
 */
const QUICK_CHAT_ID = "quick-chat";

interface QuickChatState {
  sessionId?: string;
  messages: RenderMessage[];
  prompt?: PendingPrompt;
}

/** Where a send from a composer goes: the chat on screen (or a new one), or the quick chat. */
interface ChatTarget {
  /** Undefined for a new chat, which gets its id on the first send. */
  chatId: string | undefined;
  draftKey: string;
  messages: RenderMessage[];
  sessionId: string | undefined;
  prompt: PendingPrompt | null;
  loading: boolean;
}

// The model last picked or sent with, so a new chat starts on it rather than on whatever the open chat uses.
const LAST_MODEL_KEY = "rye-last-model";
function readLastModel(): string | undefined {
  try {
    return window.localStorage.getItem(LAST_MODEL_KEY) || undefined;
  } catch {
    return undefined;
  }
}
function rememberLastModel(model: string | undefined): void {
  if (!model) return;
  try {
    window.localStorage.setItem(LAST_MODEL_KEY, model);
  } catch {
    // Private mode: new chats fall back to the default model.
  }
}
const MAX_PERSISTED_DRAFT = 20_000;

function readDrafts(): Record<string, string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DRAFTS_STORAGE_KEY) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""),
    );
  } catch {
    return {};
  }
}

function chatIdFromPath(pathname: string): string | undefined {
  const match = /^\/c\/([^/]+)\/?$/.exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * One message's address, `/c/<id>?m=<index>` (the CLI links what a terminal can't draw there: a chart, a diagram,
 * an artifact): the chat, and the message's index in it, which is scrolled to once the chat is loaded.
 */
function messageFromLocation(): { chatId: string; index: number } | null {
  const chatId = chatIdFromPath(window.location.pathname);
  const m = new URLSearchParams(window.location.search).get("m");
  if (!chatId || m === null || !/^\d{1,6}$/.test(m)) return null;
  return { chatId, index: Number(m) };
}

/**
 * "/" is Home: the greeting, a large composer and starter prompts. NEW_CHAT_PATH is a new chat that
 * looks like any other chat (composer docked at the bottom), with the greeting as a placeholder
 * that floats away when the first message goes in. Neither has a chat id until the first send.
 */
const NEW_CHAT_PATH = "/new";

/** Home or a blank new chat: addresses that show no chat, even if one was open last time. */
function isEmptyChatPath(pathname: string): boolean {
  return pathname === "/" || pathname === NEW_CHAT_PATH;
}

function chatPath(chatId: string | undefined): string {
  if (chatId) return `/c/${encodeURIComponent(chatId)}`;
  // No chat yet: stay on whichever of the two empty pages is showing.
  return window.location.pathname === NEW_CHAT_PATH ? NEW_CHAT_PATH : "/";
}

function navigate(path: string, mode: "push" | "replace" = "push") {
  if (window.location.pathname === path) return;
  if (mode === "replace") window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
}

/**
 * The page an address shows when it isn't a chat (Settings, SOPs…; see utils/routes.ts), or
 * undefined for "/" and /c/<id>. These addresses never say anything about which chat is open:
 * the chat list and the open chat are left as they are while one of them is on show.
 */
function panelForRoute(route: AppRoute): Panel | undefined {
  if (route.kind === "settings") return "settings";
  if (route.kind === "sop") return "sops";
  if (route.kind === "panel") return route.panel;
  if (route.kind === "notes") return "notes";
  if (route.kind === "board") return "board";
  return undefined;
}

// A moved address (/analytics is now /settings/usage) is rewritten first, on load and on Back/Forward.
const routeNow = () => {
  redirectMovedPath();
  return parseAppPath(window.location.pathname);
};

/** A chat that is gone stops being the address; a page other than that chat keeps its own. */
function leaveChatAddress(chatId: string | undefined) {
  if (chatId && chatIdFromPath(window.location.pathname) === chatId) navigate("/", "replace");
}

// Mirrors the server: filed chats and dedicated agent chats don't count toward the cap.
// Newest first. Nothing is dropped for being old: a chat missing from this list is deleted on
// the server by the sync below, so trimming here would silently destroy history.
function normalizeChats(chats: ChatRecord[]): ChatRecord[] {
  return [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Same details (title, model, folder, prompt…), whatever each side knows about the messages. */
function sameDetails(a: ChatRecord, b: ChatRecord): boolean {
  const details = ({ messages: _m, partial: _p, messageCount: _c, ...rest }: ChatRecord) =>
    // Unset fields and field order don't count as differences.
    JSON.stringify(Object.entries(rest).filter(([, value]) => value !== undefined).sort(([x], [y]) => x.localeCompare(y)));
  return details(a) === details(b);
}

/** A chat from the titles-only list: its messages are still to be fetched unless there are none. */
function fromSummary(summary: ChatRecord): ChatRecord {
  if (Array.isArray(summary.messages)) return summary;
  return { ...summary, messages: [], ...(summary.messageCount ? { partial: true } : {}) };
}

// A message typed while its chat's run is streaming, bound to the chat it was written in.
interface QueuedMessage {
  text: string;
  chatId: string;
  model: string | undefined;
  attachments?: AttachmentRef[];
  references?: ContextRef[];
}

/** What the composer's queued strip shows of one (QueuedTray). */
function queuedPreview(m: QueuedMessage): QueuedPreview {
  return { text: m.text, files: m.attachments?.length ?? 0, refs: m.references?.length ?? 0 };
}

// Live state of one chat's run. Kept with `running: false` when the run ends on a prompt.
interface ChatRun {
  controller: AbortController;
  running: boolean;
  sessionId: string | undefined;
  messages: RenderMessage[];
  prompt: PendingPrompt | null;
  contextPct: number | undefined;
  // Seeds env/model on the chat record if the run creates it.
  env: string | undefined;
  model: string | undefined;
}

// Skills are managed in Settings (its "skills" page), not in a panel of their own.
// "board" is one board's page, whose docked chat is the open chat (docs/design/board.md); boards have no list page.
type Panel = "home" | "chat" | "sops" | "memory" | "notes" | "tasks" | "board" | "agents" | "settings";

function markLastPaused(msgs: RenderMessage[]): RenderMessage[] {
  return msgs.map((m, i, arr) => (i === arr.length - 1 ? { ...m, paused: true } : m));
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export default function App() {
  const { refreshSops } = useSops();
  const { refreshSkills } = useSkills();
  const { refreshMemories, refreshKnowledge } = useMemories();
  const { agentById, registerNavHandlers, refreshAgents } = useAgents();
  const { envs, activeEnv: defaultEnv, switchEnv } = useEnv();
  const envsRef = useRef(envs);
  useEffect(() => { envsRef.current = envs; }, [envs]);
  const defaultEnvKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => { defaultEnvKeyRef.current = defaultEnv?.key; }, [defaultEnv?.key]);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const chatFolders = useChatFolders(chats, setChats);
  const { suggestFolder } = chatFolders;
  const [chatsHydrated, setChatsHydrated] = useState(false);
  // Setup's "Start chatting" (components/setup/FirstRun.tsx) leaves its first message in sessionStorage and opens /new;
  // it is sent once the chat list is in, with `intro: true` on that one request (the server adds what is set up).
  const introNextRef = useRef(false);
  const takeIntro = (newChat: boolean) => {
    const intro = introNextRef.current && newChat;
    introNextRef.current = false;
    return intro;
  };
  useEffect(() => {
    if (!chatsHydrated) return;
    let first: string | null = null;
    try {
      first = window.sessionStorage.getItem(FIRST_MESSAGE_KEY);
      window.sessionStorage.removeItem(FIRST_MESSAGE_KEY);
    } catch {
      first = null;
    }
    if (!first?.trim() || !isEmptyChatPath(window.location.pathname)) return;
    introNextRef.current = true;
    void sendMessage(first);
    // Once, after the chat list arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatsHydrated]);
  // Track whether the initial GET succeeded so we never PUT an empty list on a fetch failure.
  const chatsFetchOk = useRef(false);
  // Last state successfully handed to the server, keyed by chat id.
  const persistedRef = useRef<Map<string, ChatRecord>>(new Map());
  // Last /chat/history snapshot; records adopted from it are already on the server.
  const remoteRef = useRef<Map<string, ChatRecord>>(new Map());
  // The revision of the messages this tab holds, per chat (docs/design/cli.md §3.2): set when they are loaded or
  // saved, and named by every save that carries messages and every send. A copy that missed a turn written
  // elsewhere (the CLI) is then reloaded instead of saved over. Kept out of the records, so learning one after a
  // save doesn't make the chat look changed and upload it again.
  const revisionsRef = useRef<Map<string, number>>(new Map());
  // One save per chat at a time, each naming the revision the one before it returned (the latest record waits).
  const saveQueueRef = useRef<Map<string, { next: ChatRecord | null }>>(new Map());
  // The URL wins; the stored id is only a fallback when the URL names no chat and isn't Home or /new
  // (e.g. a reload on /settings keeps the last chat ready for when the user goes back to it).
  const [activeChatId, setActiveChatId] = useState<string | undefined>(
    () =>
      chatIdFromPath(window.location.pathname) ??
      (isEmptyChatPath(window.location.pathname) ? undefined : readActiveChatId()),
  );
  // Set when a chat is opened from a search result, so the list scrolls to that message.
  const [focusMessage, setFocusMessage] = useState<{ chatId: string; index: number; token: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // The model picked in ⌘K's composer, for the chat it starts only (never the open chat's); dropped when it closes.
  const [searchModel, setSearchModel] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!searchOpen) setSearchModel(undefined);
  }, [searchOpen]);
  // Cmd/Ctrl+K opens chat search from anywhere, including with the sidebar hidden.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      setSearchOpen((open) => !open);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const activeChatIdRef = useRef(activeChatId);
  useEffect(() => { activeChatIdRef.current = activeChatId; }, [activeChatId]);
  // Source of truth for runs is the ref (read synchronously by streams); `runs` mirrors it for rendering.
  const runsRef = useRef(new Map<string, ChatRun>());
  const [runs, setRuns] = useState<Readonly<Record<string, ChatRun>>>({});
  const commitRuns = useCallback(() => setRuns(Object.fromEntries(runsRef.current)), []);
  // Chats other tabs are running, keyed by tab id.
  const [remoteRuns, setRemoteRuns] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  // Chats the server is working in by itself (a task given to an agent): busy here like one another tab runs.
  const serverRunning = useServerRunningChats();
  const remoteRunningIds = useMemo(() => new Set([...[...remoteRuns.values()].flat(), ...serverRunning]), [remoteRuns, serverRunning]);
  const remoteRunningIdsRef = useRef(remoteRunningIds);
  useEffect(() => { remoteRunningIdsRef.current = remoteRunningIds; }, [remoteRunningIds]);
  const [settingsKey, setSettingsKey] = useState(0);
  // Held here so anything that wants a Settings page can land on it: openPage(settingsPath("skills" | "mcp" | …)),
  // or openAppPath from outside App. The address (/settings/<page>) decides it; see showRoute below.
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(() => {
    const route = routeNow();
    return route.kind === "settings" ? route.page : "general";
  });
  // /settings/tools/<name>: the tool the Tools page scrolls to and highlights.
  const [focusTool, setFocusTool] = useState<ToolFocus | null>(() => {
    const route = routeNow();
    return route.kind === "settings" && route.page === "tools" && route.item ? { name: route.item, token: 0 } : null;
  });
  // /sops/<id>: the SOP open in the SOPs panel.
  const [sopId, setSopId] = useState<number | null>(() => {
    const route = routeNow();
    return route.kind === "sop" ? route.id : null;
  });
  // /notes/<path>: the note open on the Notes page (its path in the vault), and a line in it to show (a search hit).
  const [notePath, setNotePath] = useState<string | null>(() => {
    const route = routeNow();
    return route.kind === "notes" ? route.path : null;
  });
  const [noteFocus, setNoteFocus] = useState<{ line: number; token: number; find?: string } | null>(null);
  // Unsent composer text per chat id (or NEW_CHAT_DRAFT).
  const [drafts, setDrafts] = useState<Record<string, string>>(readDrafts);
  const draftKey = activeChatId ?? NEW_CHAT_DRAFT;
  const input = drafts[draftKey] ?? "";
  const setDraft = useCallback((key: string, text: string) => {
    setDrafts((prev) => {
      if ((prev[key] ?? "") === text) return prev;
      const next = { ...prev };
      if (text) next[key] = text;
      else delete next[key];
      return next;
    });
  }, []);
  const setInput = (text: string) => setDraft(draftKey, text);
  // Files picked in the composer, per chat like the text. Uploaded as soon as they are picked; kept in memory only.
  const [fileDrafts, setFileDrafts] = useState<Record<string, PendingAttachment[]>>({});
  const fileDraftsRef = useRef(fileDrafts);
  fileDraftsRef.current = fileDrafts;
  const draftFiles = fileDrafts[draftKey] ?? [];
  const updateFiles = useCallback((key: string, fn: (items: PendingAttachment[]) => PendingAttachment[]) => {
    setFileDrafts((prev) => {
      const next = fn(prev[key] ?? []);
      const copy = { ...prev };
      if (next.length > 0) copy[key] = next;
      else delete copy[key];
      return copy;
    });
  }, []);
  const addFiles = useCallback((key: string, files: File[]) => {
    addAndUpload(files, MAX_ATTACHMENTS - (fileDraftsRef.current[key]?.length ?? 0), (fn) => updateFiles(key, fn));
  }, [updateFiles]);
  // SOPs and tools picked for the next message, per chat like the text.
  const [refDrafts, setRefDrafts] = useState<Record<string, ContextRef[]>>({});
  const refDraftsRef = useRef(refDrafts);
  refDraftsRef.current = refDrafts;
  const draftRefs = refDrafts[draftKey] ?? [];
  const updateRefs = useCallback((key: string, fn: (items: ContextRef[]) => ContextRef[]) => {
    setRefDrafts((prev) => {
      const next = fn(prev[key] ?? []);
      const copy = { ...prev };
      if (next.length > 0) copy[key] = next;
      else delete copy[key];
      return copy;
    });
  }, []);
  const addRef = useCallback((key: string, ref: ContextRef) => {
    // A task goes in the message's text, where the composer draws it as a pill ("take another look at T-12"); the
    // server reads it from there. Everything else is a chip above the text.
    if (ref.type === "task") {
      const token = `T-${ref.number}`;
      setDrafts((prev) => {
        const text = prev[key] ?? "";
        if (new RegExp(`(^|\\s)${token}(?!\\d)`).test(text)) return prev;
        return { ...prev, [key]: `${text}${text && !/\s$/.test(text) ? " " : ""}${token} ` };
      });
      return;
    }
    updateRefs(key, (items) => (items.some((r) => refKey(r) === refKey(ref)) || items.length >= 10 ? items : [...items, ref]));
  }, [updateRefs]);
  const removeRef = useCallback((key: string, k: string) => updateRefs(key, (items) => items.filter((r) => refKey(r) !== k)), [updateRefs]);
  // `addContextToChat` (utils/contextRefs.ts) from anywhere: a quote of a reply or a diff into a chat's draft.
  const addContextRef = useRef<(detail: AddContextDetail) => void>(() => {});
  addContextRef.current = ({ ref, chatId, focus }: AddContextDetail) => {
    addRef(chatId ?? draftKey, ref);
    const target = chatId && chatId !== activeChatId && focus ? chatsRef.current.find((c) => c.id === chatId) : undefined;
    if (target) switchToChat(target);
    // After the chip renders (and the chat opens), so the caret lands in the composer.
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(".chat-input")?.focus({ preventScroll: true })));
  };
  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddContextDetail>).detail;
      if (detail?.ref) addContextRef.current(detail);
    };
    window.addEventListener(ADD_CONTEXT_EVENT, onAdd);
    return () => window.removeEventListener(ADD_CONTEXT_EVENT, onAdd);
  }, []);
  const removeFile = useCallback((key: string, fileKey: string) => {
    updateFiles(key, (items) => {
      const gone = items.find((a) => a.key === fileKey);
      if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
      return items.filter((a) => a.key !== fileKey);
    });
  }, [updateFiles]);
  const [messageQueue, setMessageQueue] = useState<QueuedMessage[]>([]);
  const messageQueueRef = useRef<QueuedMessage[]>([]);
  const updateQueue = useCallback((fn: (q: QueuedMessage[]) => QueuedMessage[]) => {
    messageQueueRef.current = fn(messageQueueRef.current);
    setMessageQueue(messageQueueRef.current);
  }, []);
  const [pendingContext, setPendingContext] = useState<string | undefined>();
  // The quick chat's saved state (what upsertChat writes for QUICK_CHAT_ID), whether its card shows, and a
  // counter that changes with each new quick conversation (New, Save as chat) so its message list starts afresh.
  const [quickChat, setQuickChat] = useState<QuickChatState>({ messages: [] });
  const quickChatRef = useRef(quickChat);
  quickChatRef.current = quickChat;
  const [quickOpen, setQuickOpen] = useState(false);
  const quickOpenRef = useRef(false);
  quickOpenRef.current = quickOpen;
  const [quickEpoch, setQuickEpoch] = useState(0);
  // Voice mode (voice/VoiceMode.tsx; shown by the composer itself): on for one chat until ended (the mic button, Escape, or leaving
  // that chat). Every turn of that chat is then a voice turn (`voice: true`), and sendMessage tells the bar, through
  // voiceObserverRef, each reply once it is final and how the run ended: that is what gets spoken.
  const [voiceOn, setVoiceOn] = useState(false);
  // What the composer shows for voice mode (the wave, the status or the user's words); null until its code has loaded.
  const [voiceState, setVoiceState] = useState<VoiceComposerState | null>(null);
  const voiceObserverRef = useRef<VoiceRunObserver | null>(null);
  // The chat voice mode is for: its id, or null for a new chat until its first send gives it one.
  const voiceChatRef = useRef<string | null>(null);
  const endVoice = useCallback(() => setVoiceOn(false), []);
  // The Voice mode shortcut (when one is set): starts voice mode in the open chat, or ends it. Set each render below.
  const toggleVoiceRef = useRef<() => void>(() => undefined);
  // Model for the active chat. Sent with each /chat request so what the
  // dropdown shows is exactly what the session uses (no hidden global drift).
  const [selectedModel, setSelectedModel] = useState<string | undefined>();
  const selectedModelRef = useRef<string | undefined>(undefined);
  useEffect(() => { selectedModelRef.current = selectedModel; }, [selectedModel]);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Desktop: the sidebar slides in when shown and out before it unmounts (shell.css; none under reduced motion).
  const [sidebarMotion, setSidebarMotion] = useState<"in" | "out" | null>(null);
  const reducedMotion = () =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const collapseSidebar = useCallback(() => {
    if (reducedMotion()) setSidebarOpen(false);
    else setSidebarMotion("out");
  }, []);
  const endSidebarMotion = useCallback((motion: "in" | "out") => {
    if (motion === "out") setSidebarOpen(false);
    setSidebarMotion(null);
  }, []);
  // Phone width: the sidebar is a drawer over the content with its own open state, so the desktop
  // column's expanded/collapsed state survives resizing between the two. Presentation only.
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const companion = useCompanion();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerOpenRef = useRef(false);
  const drawerReturnFocusRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const closeDrawer = useCallback(() => {
    if (!drawerOpenRef.current) return;
    drawerOpenRef.current = false;
    setDrawerOpen(false);
    const back = drawerReturnFocusRef.current;
    drawerReturnFocusRef.current = null;
    // After the page has re-rendered: the page that opened the drawer may be gone (a chat or page was chosen),
    // so focus goes to the new page's menu button instead.
    window.requestAnimationFrame(() => {
      if (drawerOpenRef.current) return;
      const target = back?.isConnected ? back : document.querySelector<HTMLElement>(".main .sidebar-toggle-btn");
      target?.focus({ preventScroll: true });
    });
  }, []);
  useEffect(() => {
    if (isMobile) return;
    drawerOpenRef.current = false;
    setDrawerOpen(false);
  }, [isMobile]);
  useEffect(() => {
    const drawerShowing = isMobile && drawerOpen;
    // The page behind the open drawer can't be reached by Tab or a screen reader.
    mainRef.current?.toggleAttribute("inert", drawerShowing);
    if (!drawerShowing) return;
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>("#app-sidebar .sidebar-close-btn")?.focus();
    });
    // Capture phase, so this sees the page before a menu or dialog inside the drawer closes on the same Escape.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".modal-overlay, [role=menu], .sidebar-dropdown")) return;
      if ((e.target as Element | null)?.closest?.("input, textarea, [contenteditable=true]")) return;
      e.preventDefault();
      closeDrawer();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isMobile, drawerOpen, closeDrawer]);
  const sidebarControl = useMemo<SidebarControl>(() => ({
    drawer: isMobile,
    open: isMobile ? drawerOpen : sidebarOpen,
    show: (trigger) => {
      if (isMobile) {
        drawerReturnFocusRef.current = trigger;
        drawerOpenRef.current = true;
        setDrawerOpen(true);
      } else {
        setSidebarOpen(true);
        setSidebarMotion(reducedMotion() ? null : "in");
      }
    },
  }), [isMobile, drawerOpen, sidebarOpen]);
  // Choosing a chat or a page from the drawer closes it.
  const fromDrawer = useCallback(<A extends unknown[]>(action: (...args: A) => void) => (...args: A) => {
    action(...args);
    closeDrawer();
  }, [closeDrawer]);
  // The Artifacts panel (a chat's files and stored results) and what it shows; it follows the open chat.
  // sessionId is undefined only while the panel is pinned on a chat without a session (it shows the empty state).
  const [artifactsPanel, setArtifactsPanel] = useState<{ sessionId: string | undefined; view: ArtifactsView } | null>(null);
  const [activePanel, setActivePanel] = useState<Panel>(() => panelForRoute(routeNow()) ?? "chat");
  // The board on screen (`/boards/<id>`) and its docked chat, which is the open chat while the board shows.
  const [boardId, setBoardId] = useState<string | null>(() => {
    const route = routeNow();
    return route.kind === "board" ? route.id : null;
  });
  const [boardChatId, setBoardChatId] = useState<string | null>(null);
  // The conversation is on screen: a chat's page, or a board's docked chat.
  const showsChat = activePanel === "chat" || (activePanel === "board" && !!boardChatId);
  // A note opened here counts as recent work for the sidebar's notes (Settings → General → Sidebar), edited or not.
  useEffect(() => {
    if (activePanel === "notes" && notePath) markNoteOpened(notePath);
  }, [activePanel, notePath]);
  // Which empty page shows before a chat has messages: Home ("/", false) or a blank new chat (NEW_CHAT_PATH, true).
  const [blankChat, setBlankChat] = useState(() => window.location.pathname === NEW_CHAT_PATH);
  // The chat whose first message just went in from a blank new chat: its greeting floats away (CSS), then goes.
  const [heroExitId, setHeroExitId] = useState<string | null>(null);
  useEffect(() => {
    if (!heroExitId) return;
    const t = window.setTimeout(() => setHeroExitId(null), 600);
    return () => window.clearTimeout(t);
  }, [heroExitId]);
  const activePanelRef = useRef(activePanel);
  useEffect(() => { activePanelRef.current = activePanel; }, [activePanel]);
  // Opening another chat or page ends voice mode (a run that's going carries on, as it would in text).
  useEffect(() => {
    if (voiceOn && (activePanel !== "chat" || voiceChatRef.current !== (activeChatId ?? null))) setVoiceOn(false);
  }, [voiceOn, activeChatId, activePanel]);
  // Shows the page an address names. False for "/" and chat addresses, which the chat code handles.
  // Only page state changes here: never the chat list or the open chat.
  const showRoute = useCallback((route: AppRoute): boolean => {
    const panel = panelForRoute(route);
    if (!panel) return false;
    setActivePanel(panel);
    if (route.kind === "settings") {
      setSettingsTab(route.page);
      setFocusTool(route.page === "tools" && route.item ? { name: route.item, token: Date.now() } : null);
    } else if (route.kind === "sop") {
      setSopId(route.id);
    } else if (route.kind === "panel" && route.panel === "sops") {
      setSopId(null);
    } else if (route.kind === "notes") {
      setNotePath(route.path);
    } else if (route.kind === "board") {
      setBoardId((current) => {
        if (current !== route.id) setBoardChatId(null);
        return route.id;
      });
    }
    return true;
  }, []);
  // Go to a page with its own address (Settings, SOPs…), adding a history entry.
  const openPage = useCallback((path: string) => {
    navigate(path);
    showRoute(parseAppPath(path));
  }, [showRoute]);
  const deletedChatIdsRef = useRef(new Set<string>());
  const chatsRef = useRef<ChatRecord[]>([]);
  useEffect(() => { chatsRef.current = chats; }, [chats]);

  const activeChat = chats.find((c) => c.id === activeChatId);
  // The chat a reply's "Add as task" links back to. Only a stored chat can be linked to.
  const activeChatTitle = activeChat?.title;
  const taskSource = useMemo(() => (activeChat?.id ? { chatId: activeChat.id, title: activeChatTitle } : null), [activeChat?.id, activeChatTitle]);
  // Pinning to a board: from any stored chat but a board's own (its agent edits the board itself).
  const activeBoardId = activeChat?.boardId;
  const pinSource = useMemo(() => (activeChat?.id && !activeBoardId ? { chatId: activeChat.id, chatTitle: activeChatTitle } : null), [activeChat?.id, activeChatTitle, activeBoardId]);
  const activeRun = activeChatId ? runs[activeChatId] : undefined;
  // Another tab owns this chat's run; show it as busy here but never mirror its stream.
  const remoteRunning = Boolean(activeChatId && !activeRun?.running && remoteRunningIds.has(activeChatId));
  const loading = Boolean(activeRun?.running) || remoteRunning;
  const serverWorkingHere = Boolean(activeChatId && activeChat?.kind === "run" && serverRunning.has(activeChatId));
  const isViewingInflight = Boolean(activeRun);
  const displayMessages: RenderMessage[] = activeRun ? activeRun.messages : (activeChat?.messages ?? []);
  // The list loads titles only; the chat on screen fetches its messages (see the effect below).
  const activeNeedsLoad = Boolean(activeChat?.partial) && !activeRun;
  const [chatLoadError, setChatLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    const id = activeChatId;
    if (!id || !activeNeedsLoad) return;
    let cancelled = false;
    setChatLoadError(null);
    void fetch(`/chat/history/${id}`)
      .then((r) => (r.ok ? (r.json() as Promise<ChatRecord>) : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((full) => {
        if (cancelled || !Array.isArray(full.messages)) return;
        const current = chatsRef.current.find((c) => c.id === id);
        if (!current?.partial) return;
        // Details edited here while it loaded (a rename) are kept; a copy saved elsewhere since wins outright.
        const { partial: _partial, messageCount: _count, ...details } = full.updatedAt > current.updatedAt ? full : current;
        const loaded: ChatRecord = { ...details, messages: full.messages };
        revisionsRef.current.set(id, full.revision ?? 0);
        // Nothing here differs from the server unless this tab had unsaved edits, so don't upload it back.
        const clean = current === persistedRef.current.get(id) || current === remoteRef.current.get(id);
        if (clean) remoteRef.current.set(id, loaded);
        setChats((prev) =>
          prev.map((c) => {
            if (c.id !== id || !c.partial) return c;
            if (c === current) return loaded;
            // Edited between the lines above and this update: keep that edit, add the messages.
            const { partial: _p, messageCount: _c, ...edited } = c;
            return { ...edited, messages: full.messages };
          }),
        );
      })
      .catch(() => {
        if (!cancelled) setChatLoadError(id);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChatId, activeNeedsLoad, loadAttempt]);
  const displaySessionId = activeRun ? activeRun.sessionId : activeChat?.sessionId;
  // A message's address (`/c/<id>?m=<index>`, opened on load or by Back/Forward): scrolled to once its chat is loaded.
  const addressedMessageRef = useRef(messageFromLocation());
  useEffect(() => {
    const onPop = () => {
      addressedMessageRef.current = messageFromLocation();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    const wanted = addressedMessageRef.current;
    if (!wanted || !chatsHydrated || wanted.chatId !== activeChatId || activeNeedsLoad) return;
    addressedMessageRef.current = null;
    const count = displayMessages.length;
    if (count === 0) return;
    setFocusMessage({ chatId: wanted.chatId, index: Math.min(wanted.index, count - 1), token: Date.now() });
  }, [activeChatId, activeNeedsLoad, chatsHydrated, displayMessages.length]);

  // PII mode for the chat on show (utils/pii.ts): its switch is in the header's ⋯ menu. A chat with no session yet
  // (Home, a new chat) keeps the user's choice here until its first message carries it.
  const [newChatPii, setNewChatPii] = useState<boolean | null>(null);
  const newChatPiiRef = useRef(newChatPii);
  useEffect(() => { newChatPiiRef.current = newChatPii; }, [newChatPii]);
  const chatPii = useChatPii(displaySessionId || undefined, activeRun?.env ?? (activeChat?.env || defaultEnv?.key), newChatPii, setNewChatPii);
  const chatArtifacts = useChatArtifacts(displaySessionId, loading);
  const artifactCount = displaySessionId && chatArtifacts.sessionId === displaySessionId
    ? chatArtifacts.files.length + chatArtifacts.results.length
    : 0;
  // Pinned docks the panel beside the chat (wide windows only); the choice is remembered in this browser.
  const canPinArtifacts = useCanPinArtifacts();
  const [artifactsPinPref, setArtifactsPinPref] = useState(readArtifactsPinned);
  const artifactsPinned = artifactsPinPref && canPinArtifacts && !isMobile;
  // The docked column moves like the left sidebar (artifacts.css): it slides open (`in`) and shut (`out`, then it is
  // unmounted), a floating card being pinned stays put while the chat eases narrower (`pin`), and an unpinned one
  // floats at once while a spacer gives the column's room back to the chat (`unpin`). Each is cleared when its
  // animation ends; none under reduced motion.
  const [dockMotion, setDockMotion] = useState<ArtifactsDockMotion | "unpin" | null>(null);
  const artifactsLeaveTimer = useRef<number | null>(null);
  const artifactsOpen = artifactsPanel !== null;
  const toggleArtifactsPin = useCallback(() => {
    const next = !artifactsPinPref;
    rememberArtifactsPinned(next);
    setArtifactsPinPref(next);
    if (artifactsOpen && !reducedMotion()) setDockMotion(next ? "pin" : "unpin");
  }, [artifactsPinPref, artifactsOpen]);
  // Opened while pinned (from closed, not when it follows another chat): it slides open. Set before paint, so its
  // first frame is already the start of the slide.
  const artifactsWasOpen = useRef(artifactsOpen);
  useLayoutEffect(() => {
    if (artifactsOpen && !artifactsWasOpen.current && artifactsPinned && !reducedMotion()) setDockMotion("in");
    artifactsWasOpen.current = artifactsOpen;
  }, [artifactsOpen, artifactsPinned]);
  const closeArtifactsNow = useCallback(() => {
    if (artifactsLeaveTimer.current !== null) window.clearTimeout(artifactsLeaveTimer.current);
    artifactsLeaveTimer.current = null;
    setDockMotion(null);
    setArtifactsPanel(null);
  }, []);
  const dismissArtifacts = useCallback(() => {
    if (!artifactsPinned || reducedMotion()) {
      closeArtifactsNow();
      return;
    }
    if (artifactsLeaveTimer.current !== null) return;
    setDockMotion("out");
    // Unmounted when the slide ends (endDockMotion); this is only a backstop for an animationend that never comes
    // (a hidden tab).
    artifactsLeaveTimer.current = window.setTimeout(closeArtifactsNow, 1000);
  }, [artifactsPinned, closeArtifactsNow]);
  const endDockMotion = useCallback((motion: ArtifactsDockMotion | "unpin") => {
    if (motion === "out") closeArtifactsNow();
    else setDockMotion((m) => (m === motion ? null : m));
  }, [closeArtifactsNow]);
  useEffect(() => () => {
    if (artifactsLeaveTimer.current !== null) window.clearTimeout(artifactsLeaveTimer.current);
  }, []);
  // The panel follows the open chat. Floating: another chat shows its own list, or the panel closes when that
  // chat has nothing (checked once its lists arrive), and a new chat closes it. Pinned: it stays docked and shows
  // whatever the open chat has, even nothing, so the chat beside it never changes width on its own.
  const artifactsFollowRef = useRef<string | null>(null);
  // Before paint: the panel is drawn only for the chat on show, so a docked one would otherwise vanish for a frame on
  // a chat switch, the chat jumping wide and back.
  useLayoutEffect(() => {
    if (!artifactsPanel || artifactsPanel.sessionId === displaySessionId) return;
    if (artifactsPinned) {
      setArtifactsPanel({ sessionId: displaySessionId, view: { kind: "list" } });
      return;
    }
    if (!displaySessionId) {
      setArtifactsPanel(null);
      return;
    }
    artifactsFollowRef.current = displaySessionId;
    setArtifactsPanel({ sessionId: displaySessionId, view: { kind: "list" } });
  }, [displaySessionId, artifactsPanel, artifactsPinned]);
  useEffect(() => {
    const followed = artifactsFollowRef.current;
    if (!followed || chatArtifacts.sessionId !== followed) return;
    artifactsFollowRef.current = null;
    if (!artifactsPinned && !chatArtifacts.error && chatArtifacts.files.length + chatArtifacts.results.length === 0) {
      setArtifactsPanel((p) => (p?.sessionId === followed ? null : p));
    }
  }, [chatArtifacts.sessionId, chatArtifacts.files, chatArtifacts.results, chatArtifacts.error, artifactsPinned]);
  // One artifact maximized over the window (ArtifactViewer). It is separate from the panel on purpose: opening
  // and closing it never opens, closes or moves the panel, so the chat and the panel are as they were after it.
  const [artifactViewer, setArtifactViewer] = useState<{ sessionId: string; item: ArtifactItem } | null>(null);
  const chatArtifactsRef = useRef(chatArtifacts);
  chatArtifactsRef.current = chatArtifacts;
  // Where an artifact opens, from a message card, a tool row or the panel's list: data (a table result, a CSV
  // file) and HTML pages straight in the maximized viewer, since the panel is too narrow for a grid or a
  // report; documents and text in the panel.
  const openArtifact = useCallback((item: ArtifactItem, hint?: Parameters<typeof opensMaximized>[2]) => {
    if (!displaySessionId) return;
    if (opensMaximized(item, chatArtifactsRef.current, hint)) setArtifactViewer({ sessionId: displaySessionId, item });
    else setArtifactsPanel({ sessionId: displaySessionId, view: item });
  }, [displaySessionId]);
  // It belongs to the chat on screen: another chat or page (Back, a notification, a deleted chat) closes it.
  useEffect(() => {
    if (artifactViewer && (artifactViewer.sessionId !== displaySessionId || !showsChat)) setArtifactViewer(null);
  }, [artifactViewer, displaySessionId, showsChat]);
  const artifactsControl = useMemo<ArtifactsPanelControl | null>(
    () => (displaySessionId
      ? {
          openFile: (id, version, format) => openArtifact({ kind: "file", id, version }, { format }),
          openResult: (id, kind) => openArtifact({ kind: "result", id }, { resultKind: kind }),
        }
      : null),
    [displaySessionId, openArtifact],
  );
  const visiblePrompt = activeRun ? activeRun.prompt : (activeChat?.pendingPrompt ?? null);
  const contextPct = activeRun?.contextPct;
  const activeQueue = messageQueue.filter((m) => m.chatId === activeChatId);
  // The two places a composer sends from: the chat on screen and the quick chat.
  const mainTarget: ChatTarget = {
    chatId: activeChatId,
    draftKey,
    messages: displayMessages,
    sessionId: displaySessionId || undefined,
    prompt: visiblePrompt,
    loading,
  };
  const quickRun = runs[QUICK_CHAT_ID];
  const quickTarget: ChatTarget = {
    chatId: QUICK_CHAT_ID,
    draftKey: QUICK_CHAT_ID,
    messages: quickRun ? quickRun.messages : quickChat.messages,
    sessionId: quickRun?.sessionId ?? quickChat.sessionId,
    prompt: quickRun ? quickRun.prompt : (quickChat.prompt ?? null),
    loading: Boolean(quickRun?.running),
  };
  // Read by a quick chat edit or retry, which sends the messages it rewinds (the server has no copy of them).
  const quickMessagesRef = useRef(quickTarget.messages);
  quickMessagesRef.current = quickTarget.messages;
  const quickQueue = messageQueue.filter((m) => m.chatId === QUICK_CHAT_ID);
  // The quick chat isn't a listed chat: not shown running in the sidebar, nor announced to other tabs.
  const runningChatIds = useMemo(
    () => new Set(Object.keys(runs).filter((id) => runs[id].running && id !== QUICK_CHAT_ID)),
    [runs],
  );
  const sidebarRunningIds = useMemo(
    () => (remoteRunningIds.size ? new Set([...runningChatIds, ...remoteRunningIds]) : runningChatIds),
    [runningChatIds, remoteRunningIds],
  );
  // Stable across token updates, so presence is only announced when the set changes.
  const runningKey = [...runningChatIds].sort().join("\n");
  const chatOnScreen = showsChat ? activeChatId : undefined;
  // Desktop notifications and the tab title count skip the chat on screen and clear once it is seen.
  useNotifications(chatOnScreen);
  const pickerEnvKey =
    (chatOnScreen ? (activeChat?.env ?? activeRun?.env) : undefined) ?? defaultEnv?.key;
  // Bites underline only what the chat's environment can look up (utils/bitesApi.ts).
  useEffect(() => setBitesEnv(pickerEnvKey), [pickerEnvKey]);

  // Opening a chat clears its unread flag.
  useEffect(() => {
    if (!showsChat || !activeChat?.unread) return;
    const id = activeChat.id;
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, unread: undefined } : c)));
  }, [showsChat, activeChat?.id, activeChat?.unread]);

  useEffect(() => {
    try {
      if (activeChatId) window.localStorage.setItem(ACTIVE_CHAT_STORAGE_KEY, activeChatId);
      else window.localStorage.removeItem(ACTIVE_CHAT_STORAGE_KEY);
    } catch {
      // History still works when storage is unavailable (for example, privacy mode).
    }
  }, [activeChatId]);

  useEffect(() => {
    try {
      // The quick chat's draft goes with it on a reload.
      const kept = Object.entries(drafts).filter(([key, text]) => key !== QUICK_CHAT_ID && key !== SEARCH_COMPOSE_DRAFT && text.length <= MAX_PERSISTED_DRAFT);
      if (kept.length) window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
      else window.localStorage.removeItem(DRAFTS_STORAGE_KEY);
    } catch {
      // Drafts still live in memory when storage is unavailable or full.
    }
  }, [drafts]);

  // Back/forward switches chats; "/" is a new chat. Other pages' addresses show that page and leave the chat alone.
  useEffect(() => {
    const onPopState = () => {
      if (showRoute(routeNow())) return;
      const id = chatIdFromPath(window.location.pathname);
      const chat = id ? chatsRef.current.find((c) => c.id === id) : undefined;
      const run = id ? runsRef.current.get(id) : undefined;
      setActivePanel("chat");
      setPendingContext(undefined);
      if (id && (chat || run)) {
        setActiveChatId(id);
        setSelectedModel(chat?.model ?? run?.model);
        return;
      }
      if (id) navigate("/", "replace");
      setBlankChat(window.location.pathname === NEW_CHAT_PATH);
      setActiveChatId(undefined);
      setSelectedModel(readLastModel());
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [showRoute]);

  useEffect(() => {
    if (!chatsHydrated || !activeChat || selectedModelRef.current !== undefined) return;
    setSelectedModel(activeChat.model);
  }, [activeChat, chatsHydrated]);

  useEffect(() => {
    let cancelled = false;
    void fetch("/chat/history?summary=1")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<ChatRecord[]>;
      })
      .then((loaded) => {
        if (cancelled) return;
        chatsFetchOk.current = true;
        // Every chat, titles and details only; a chat's messages are fetched when it is opened.
        const normalized = normalizeChats((Array.isArray(loaded) ? loaded : []).map(fromSummary));
        // Seed the sync baseline so hydration doesn't re-upload what we just read.
        persistedRef.current = new Map(normalized.map((c) => [c.id, c]));
        // A chat with no messages is whole already; the others get theirs (and their revision) when opened.
        for (const c of normalized) if (!c.partial) revisionsRef.current.set(c.id, c.revision ?? 0);
        remoteRef.current = new Map(normalized.map((c) => [c.id, c]));
        setChats(normalized);
        const known = (id: string) => normalized.some((chat) => chat.id === id) || runsRef.current.has(id);
        const urlChatId = chatIdFromPath(window.location.pathname);
        const current = activeChatIdRef.current;
        let next: string | undefined;
        if (urlChatId !== undefined) next = known(urlChatId) ? urlChatId : undefined;
        // Home and /new show no chat unless one was started here before the list arrived.
        else if (isEmptyChatPath(window.location.pathname)) next = current && known(current) ? current : undefined;
        else next = current && known(current) ? current : normalized.find((chat) => chat.pendingPrompt)?.id;
        setActiveChatId(next);
        // On another page's address (/settings…), the address stays; the chat is there for when the user goes back to it.
        if (!panelForRoute(routeNow())) navigate(chatPath(next), "replace");
        setDrafts((prev) => {
          const kept = Object.entries(prev).filter(([key]) => key === NEW_CHAT_DRAFT || known(key));
          return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
        });
      })
      .catch(() => {
        if (cancelled) return;
        // Don't call setChats([]) here — a fetch failure should never wipe persisted data.
        // Leave chats as [] (the initial state) and mark hydrated so the UI unblocks.
      })
      .finally(() => {
        if (!cancelled) setChatsHydrated(true);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * The stored chat, taken in place of this tab's copy because that copy missed a turn written elsewhere (the CLI):
   * a save of it was refused (409 `stale`) or a message sent from it was. Nothing of the stored chat is overwritten.
   * The tab's own unsent draft is untouched (drafts are kept apart from the chat record).
   */
  function takeStoredChat(stored: ChatRecord) {
    const id = stored.id;
    if (!Array.isArray(stored.messages) || deletedChatIdsRef.current.has(id)) return;
    const run = runsRef.current.get(id);
    if (run?.running) {
      // This tab's own run is writing the chat (no other writer can run in its session meanwhile): its next save
      // names the stored revision.
      revisionsRef.current.set(id, stored.revision ?? 0);
      return;
    }
    // A run parked on a question is superseded by the stored chat (the question may have been answered elsewhere).
    if (run) {
      runsRef.current.delete(id);
      commitRuns();
    }
    revisionsRef.current.set(id, stored.revision ?? 0);
    const { partial: _p, messageCount: _c, ...record } = stored;
    const next: ChatRecord = { ...record, messages: stored.messages };
    // Already on the server: never uploaded back.
    remoteRef.current.set(id, next);
    persistedRef.current.set(id, next);
    setChats((prev) => normalizeChats(prev.map((c) => (c.id === id ? next : c))));
  }

  /** Saves one chat, one request at a time per chat, each naming the revision the tab holds. */
  function putChat(chat: ChatRecord) {
    const queue = saveQueueRef.current.get(chat.id);
    if (queue) {
      queue.next = chat;
      return;
    }
    const entry: { next: ChatRecord | null } = { next: chat };
    saveQueueRef.current.set(chat.id, entry);
    void (async () => {
      while (entry.next) {
        const record = entry.next;
        entry.next = null;
        // A chat whose messages were never loaded is saved without them, so the server keeps its own.
        const body = chatSaveBody(record, revisionsRef.current.get(record.id));
        try {
          const res = await fetch(`/chat/history/${record.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const answer = (await res.json().catch(() => null)) as { revision?: number; code?: string; chat?: ChatRecord } | null;
          if (res.ok && body.messages && typeof answer?.revision === "number") revisionsRef.current.set(record.id, answer.revision);
          else if (res.status === 409 && answer?.code === "stale" && answer.chat) {
            takeStoredChat(answer.chat);
            // This tab's own run goes on writing: its latest copy is saved again against the stored revision.
            if (runsRef.current.get(record.id)?.running && !entry.next) entry.next = chatsRef.current.find((c) => c.id === record.id) ?? null;
          }
        } catch {
          // Best-effort persistence; keep UI responsive even if backend is down.
        }
      }
      saveQueueRef.current.delete(chat.id);
    })();
  }

  // Persist only what actually changed. Records are replaced immutably, so a
  // reference diff against the last-synced snapshot identifies dirty chats.
  useEffect(() => {
    if (!chatsHydrated || !chatsFetchOk.current) return;
    const timer = window.setTimeout(() => {
      const previous = persistedRef.current;
      const next = new Map(chats.map((c) => [c.id, c]));

      for (const chat of chats) {
        if (previous.get(chat.id) === chat || remoteRef.current.get(chat.id) === chat) continue;
        putChat(chat);
      }

      for (const id of previous.keys()) {
        if (next.has(id)) continue;
        const sessionId = previous.get(id)?.sessionId;
        const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
        void fetch(`/chat/history/${id}${query}`, { method: "DELETE" }).catch(() => {});
      }

      persistedRef.current = next;
    }, SYNC_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [chats, chatsHydrated]);

  // Pull history changed by other tabs. Runs, unsaved edits and drafts in this tab always win.
  const refreshChats = useCallback(async () => {
    if (!chatsFetchOk.current) return;
    let remote: ChatRecord[];
    try {
      const res = await fetch("/chat/history?summary=1");
      if (!res.ok) return;
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data)) return;
      // Still every chat (absence means deleted), just without messages.
      remote = normalizeChats((data as ChatRecord[]).map(fromSummary));
    } catch {
      return;
    }
    const before = remoteRef.current;
    const remoteById = new Map(remote.map((c) => [c.id, c]));
    remoteRef.current = remoteById;
    // Only chats the server had before count as deleted elsewhere; a fresh local chat may not be saved yet.
    const gone = (id: string) => before.has(id) && !remoteById.has(id) && !runsRef.current.get(id)?.running;

    // A run parked on a prompt is superseded once another tab answers it or deletes the chat.
    let runsChanged = false;
    for (const [id, run] of runsRef.current) {
      if (run.running) continue;
      const fresh = remoteById.get(id);
      const local = chatsRef.current.find((c) => c.id === id);
      if (gone(id) || (fresh && local && fresh.updatedAt > local.updatedAt)) {
        runsRef.current.delete(id);
        runsChanged = true;
      }
    }
    if (runsChanged) commitRuns();

    setChats((prev) => {
      let changed = false;
      const next: ChatRecord[] = [];
      for (const local of prev) {
        const fresh = remoteById.get(local.id);
        if (!fresh) {
          if (gone(local.id)) changed = true;
          else next.push(local);
          continue;
        }
        const dirty = local !== persistedRef.current.get(local.id) && local !== before.get(local.id);
        // An older server copy means our own save hasn't landed yet.
        if (runsRef.current.has(local.id) || dirty || fresh.updatedAt < local.updatedAt) {
          // Folder fields and the board are server-owned, so they follow the server even when the local record wins.
          if (local.folderId === fresh.folderId && local.folderSuggestionDismissed === fresh.folderSuggestionDismissed && local.boardId === fresh.boardId) {
            next.push(local);
          } else {
            next.push({ ...local, folderId: fresh.folderId, folderSuggestionDismissed: fresh.folderSuggestionDismissed, boardId: fresh.boardId });
            changed = true;
          }
        } else if (
          fresh.updatedAt > local.updatedAt ||
          // Written elsewhere (a turn from the terminal) at the same clock: the revision says so.
          (!local.partial && (fresh.revision ?? 0) > (revisionsRef.current.get(local.id) ?? 0))
        ) {
          // Saved again elsewhere: take the server's details. Its messages aren't in the titles-only
          // list, so the chat is marked partial (never saved with messages, never sent into) and is
          // fetched again if it is on screen; what this tab already has stays visible meanwhile.
          const adopted = fresh.partial && !local.partial ? { ...fresh, messages: local.messages } : fresh;
          if (!fresh.partial) revisionsRef.current.set(local.id, fresh.revision ?? 0);
          remoteById.set(local.id, adopted);
          next.push(adopted);
          changed = true;
        } else if (sameDetails(local, fresh)) {
          // Keep the existing object so nothing re-renders or re-uploads.
          remoteById.set(local.id, local);
          next.push(local);
        } else {
          // Same messages (same updatedAt), different details, e.g. filed in a folder elsewhere:
          // take the details and keep whatever messages this tab has loaded.
          const merged = { ...fresh, messages: local.messages, partial: local.partial };
          if (!merged.partial) delete merged.partial;
          remoteById.set(local.id, merged);
          next.push(merged);
          changed = true;
        }
      }
      const localIds = new Set(prev.map((c) => c.id));
      for (const fresh of remote) {
        if (localIds.has(fresh.id) || deletedChatIdsRef.current.has(fresh.id)) continue;
        if (!fresh.partial) revisionsRef.current.set(fresh.id, fresh.revision ?? 0);
        next.push(fresh);
        changed = true;
      }
      return changed ? normalizeChats(next) : prev;
    });

    const goneIds = new Set([...before.keys()].filter(gone));
    if (goneIds.size === 0) return;
    const active = activeChatIdRef.current;
    updateQueue((q) => q.filter((m) => !goneIds.has(m.chatId)));
    setDrafts((prev) => {
      if (!Object.keys(prev).some((key) => goneIds.has(key))) return prev;
      const next = { ...prev };
      for (const id of goneIds) {
        const text = next[id];
        delete next[id];
        // Unsent text in the chat on screen moves to the new-chat composer instead of vanishing.
        if (id === active && text && !next[NEW_CHAT_DRAFT]) next[NEW_CHAT_DRAFT] = text;
      }
      return next;
    });
    if (active && goneIds.has(active)) {
      setActiveChatId(undefined);
      leaveChatAddress(active);
    }
    const goneSessions = new Set([...goneIds].map((id) => before.get(id)?.sessionId).filter(Boolean));
    setArtifactsPanel((p) => (p && goneSessions.has(p.sessionId) ? null : p));
  }, [commitRuns, updateQueue]);
  useSyncRefresh("chats", () => void refreshChats());
  // A chat the server runs (a task's run) changes with no tab having saved it: the server says when, and the
  // list is read again, which shows a new run's chat and re-fetches the open one's messages.
  useEffect(() => {
    let timer: number | undefined;
    const off = onRunChatChanged(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refreshChats(), 120);
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [refreshChats]);

  // A chat of another kind (a code session) has a view of its own (chat/kinds.tsx), once the server supports the kind.
  const KindView = useKindView(activeChat);

  // Find in chat (⌘F over a conversation, or ⌘K opening a message hit): Rye's own bar, since a long chat draws only a
  // window of its messages (components/chat/ChatFind.tsx).
  const chatFind = useChatFind({
    chatId: activeChatId,
    messages: displayMessages,
    available: showsChat && !KindView && !searchOpen && displayMessages.length > 0,
    // Search found the message by another form of a word: no literal match there, so show the message as before.
    onMissing: (index) => {
      if (activeChatId) setFocusMessage({ chatId: activeChatId, index, token: Date.now() });
    },
  });

  useEffect(() => {
    const localRunning = () => [...runsRef.current].filter(([, run]) => run.running).map(([id]) => id);
    // Tab id -> last time it announced; tabs that miss a roll call are dropped (closed or crashed).
    const lastSeen = new Map<string, number>();
    let rollCall: number | undefined;
    const off = onSyncMessage((msg) => {
      if (msg.kind === "hello") {
        publish({ kind: "runs", chatIds: localRunning() });
      } else if (msg.kind === "runs") {
        lastSeen.set(msg.from, Date.now());
        setRemoteRuns((prev) => {
          if (!msg.chatIds.length && !prev.has(msg.from)) return prev;
          const next = new Map(prev);
          if (msg.chatIds.length) next.set(msg.from, msg.chatIds);
          else next.delete(msg.from);
          return next;
        });
      } else if (msg.topic === "settings") {
        setSettingsKey((k) => k + 1);
      }
    });
    const onShow = () => {
      if (document.hidden) return;
      const askedAt = Date.now();
      publish({ kind: "hello" });
      window.clearTimeout(rollCall);
      rollCall = window.setTimeout(() => {
        setRemoteRuns((prev) => {
          const stale = [...prev.keys()].filter((tab) => (lastSeen.get(tab) ?? 0) < askedAt);
          if (!stale.length) return prev;
          const next = new Map(prev);
          for (const tab of stale) next.delete(tab);
          return next;
        });
      }, 1500);
    };
    const onHide = () => publish({ kind: "runs", chatIds: [] });
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("pagehide", onHide);
    publish({ kind: "hello" });
    return () => {
      off();
      window.clearTimeout(rollCall);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("pagehide", onHide);
    };
  }, []);

  useEffect(() => {
    publish({ kind: "runs", chatIds: runningKey ? runningKey.split("\n") : [] });
  }, [runningKey]);

  const upsertChat = useCallback((id: string, sid: string, msgs: RenderMessage[], prompt?: PendingPrompt) => {
    // The quick chat is kept in its own state, never in `chats` (so never listed, saved or deleted by absence).
    // A run that hasn't learned its session yet passes the chat id as one: that is no session.
    if (id === QUICK_CHAT_ID) {
      const sessionId = sid === QUICK_CHAT_ID ? quickChatRef.current.sessionId : sid;
      setQuickChat({ sessionId, messages: msgs, ...(prompt ? { prompt } : {}) });
      return;
    }
    if (deletedChatIdsRef.current.has(id)) return;
    const fallbackTitle = msgs.find((m) => m.role === "user" && !m.kind)?.content.slice(0, 60) ?? "New chat";
    setChats((prev) => {
      const idx = prev.findIndex((c) => c.id === id);
      const existing = idx === -1 ? undefined : prev[idx];
      // Second line of defence behind the send guard: never write a run's messages over a chat
      // whose own messages were not loaded, since that would erase them on the next save.
      if (existing?.partial) {
        console.error(`[chat] refused to overwrite unloaded chat ${id}`);
        return prev;
      }
      const run = runsRef.current.get(id);
      const record: ChatRecord = {
        ...existing,
        id,
        // Keep an AI-generated or user-renamed title; only untitled chats take the first message.
        title: existing?.title && existing.title !== "New chat" ? existing.title : fallbackTitle,
        sessionId: sid,
        messages: msgs,
        updatedAt: Date.now(),
        // The chat's own model and env win over whatever chat is on screen now.
        model: existing?.model ?? run?.model ?? selectedModelRef.current,
        env: existing?.env ?? run?.env,
        pendingPrompt: prompt,
      };
      if (idx === -1) return [record, ...prev];
      const next = [...prev];
      next[idx] = record;
      next.unshift(next.splice(idx, 1)[0]);
      return next;
    });
  }, []);

  /** Fire-and-forget: generate an AI title and patch the chat record */
  const generateTitle = useCallback((chatId: string, userMsg: string, assistantMsg: string, sessionId?: string) => {
    void fetch("/chat/title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The session, so a chat in PII mode has its title written under its own scope (the server masks what the
      // title model is sent and restores the title).
      body: JSON.stringify({ user_message: userMsg, assistant_response: assistantMsg, session_id: sessionId || chatsRef.current.find((c) => c.id === chatId)?.sessionId || undefined }),
    })
      .then((r) => r.json())
      .then((data: { title?: string }) => {
        if (data.title) {
          setChats((prev) => prev.map((c) => c.id === chatId ? { ...c, title: data.title! } : c));
        }
      })
      .catch(() => { /* silent */ })
      .finally(() => suggestFolder(chatId));
  }, [suggestFolder]);

  // Each chat's /goal, kept by the server (goals.json): fetched when a chat opens, updated live by `goal` events.
  const [chatGoals, setChatGoals] = useState<Record<string, GoalState | null>>({});
  const setChatGoal = useCallback((chatId: string, goal: GoalState | null) => {
    setChatGoals((prev) => (prev[chatId] === goal ? prev : { ...prev, [chatId]: goal }));
  }, []);
  // Opening a chat this tab knows nothing about yet: ask the server whether it has a goal being worked on.
  const goalSessionId = activeChat?.sessionId;
  useEffect(() => {
    const chatId = activeChatId;
    if (!chatId || chatId === QUICK_CHAT_ID || !goalSessionId) return;
    let stale = false;
    fetch(`/chat/goal/${encodeURIComponent(goalSessionId)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ goal: GoalState | null }>) : { goal: null }))
      .then(({ goal }) => {
        if (stale) return;
        // Live events win: only fill in a chat this tab hasn't heard about.
        setChatGoals((prev) => (chatId in prev ? prev : { ...prev, [chatId]: goal?.status === "active" ? goal : null }));
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [activeChatId, goalSessionId]);

  // Updates chatsRef synchronously too, so a send in the same tick sees the new env.
  const setChatEnv = useCallback((chatId: string, env: string) => {
    const apply = (list: ChatRecord[]) =>
      list.map((c) => (c.id === chatId && c.env !== env ? { ...c, env } : c));
    chatsRef.current = apply(chatsRef.current);
    setChats(apply);
    const run = runsRef.current.get(chatId);
    if (run) runsRef.current.set(chatId, { ...run, env });
  }, []);

  // A stored env that no longer exists in config falls back to the global default.
  function resolveEnv(chatId: string): string | undefined {
    const stored = chatsRef.current.find((c) => c.id === chatId)?.env;
    const known = envsRef.current;
    if (stored && (known.length === 0 || known.some((e) => e.key === stored))) return stored;
    return defaultEnvKeyRef.current;
  }

  function isOnScreen(chatId: string) {
    return activePanelRef.current === "chat" && activeChatIdRef.current === chatId;
  }

  // One POST updates the global default (inherited by new chats); the chat on screen keeps it too.
  function changeEnv(key: string) {
    if (chatOnScreen) setChatEnv(chatOnScreen, key);
    void switchEnv(key);
  }

  function stopActiveRun() {
    if (!activeChatId) return;
    runsRef.current.get(activeChatId)?.controller.abort();
    // A background run belongs to the server: leaving its stream stops nothing, so Stop is said outright.
    if (activeChat?.kind === "run") {
      void fetch(`/chat/runs/${encodeURIComponent(activeChatId)}/stop`, { method: "POST", headers: { "Content-Type": "application/json" } }).catch(() => {});
    }
  }

  function switchToChat(chat: ChatRecord) {
    setActiveChatId(chat.id);
    setActivePanel("chat");
    setPendingContext(undefined);
    setSelectedModel(chat.model);
    navigate(chatPath(chat.id));
  }

  /**
   * Opens a chat the server made (a new code session, a session's card in its parent chat). The list
   * may not have it yet, so it is re-read first; only adding to the list, never dropping from it.
   */
  async function openChatById(chatId: string, title = "Code session") {
    if (!chatsRef.current.some((c) => c.id === chatId)) await refreshChats();
    // refreshChats updates remoteRef at once; the list state (and chatsRef) catch up on the next render.
    const found = chatsRef.current.find((c) => c.id === chatId) ?? remoteRef.current.get(chatId);
    if (found) return switchToChat(found);
    // Not listed yet: show it now, its messages to be fetched like any unopened chat.
    const placeholder: ChatRecord = { id: chatId, title, sessionId: "", messages: [], updatedAt: Date.now(), kind: "code", partial: true };
    deletedChatIdsRef.current.delete(chatId);
    setChats((prev) => (prev.some((c) => c.id === chatId) ? prev : normalizeChats([placeholder, ...prev])));
    switchToChat(placeholder);
  }
  /**
   * A board's page shows its docked chat (BoardFrame's `onChat`): that chat becomes the open chat without leaving the
   * board's address. A chat the list doesn't have yet (a board made a moment ago) is read first.
   */
  async function showBoardChat(chatId: string | null) {
    setBoardChatId(chatId);
    if (!chatId) return;
    if (!chatsRef.current.some((c) => c.id === chatId)) await refreshChats();
    const found = chatsRef.current.find((c) => c.id === chatId) ?? remoteRef.current.get(chatId);
    if (!found) return;
    setActiveChatId(chatId);
    setPendingContext(undefined);
    setSelectedModel(found.model);
  }

  /** Cards selected on a board are its chat's reference chips: those of that board follow the selection. */
  const selectBoardCards = useCallback((board: string, cards: BoardCard[]) => {
    const chatId = boardChatIdRef.current;
    if (!chatId) return;
    updateRefs(chatId, (refs) => [
      ...refs.filter((r) => r.type !== "board_card" || r.board !== board),
      ...cards.map((c): ContextRef => ({ type: "board_card", board, card: c.number, title: cardLabel(c) })),
    ]);
  }, [updateRefs]);
  const boardChatIdRef = useRef(boardChatId);
  boardChatIdRef.current = boardChatId;

  async function newBoard() {
    try {
      const board = await createBoard();
      openPage(boardPath(board.id));
    } catch {
      // The board list shows nothing new; nothing else to undo.
    }
  }

  // While a board shows, its chat stays the open chat (the chat list arriving late must not put another one there).
  useEffect(() => {
    if (activePanel !== "board" || !boardChatId || activeChatId === boardChatId) return;
    if (chats.some((c) => c.id === boardChatId)) setActiveChatId(boardChatId);
  }, [activePanel, boardChatId, activeChatId, chats]);

  const sidebarChats = useMemo(() => (chats.some((c) => c.boardId) ? chats.filter((c) => !c.boardId) : chats), [chats]);
  // The boards' chats: never listed as chats, but their board's row in the sidebar carries their marks.
  const boardChats = useMemo(() => chats.filter((c) => c.boardId), [chats]);

  const openChatByIdRef = useRef(openChatById);
  openChatByIdRef.current = openChatById;
  useEffect(() => {
    const onOpen = (e: Event) => {
      const chatId = (e as CustomEvent<{ chatId?: string }>).detail?.chatId;
      if (chatId) void openChatByIdRef.current(chatId);
    };
    window.addEventListener("rye:open-chat", onOpen);
    return () => window.removeEventListener("rye:open-chat", onOpen);
  }, []);

  function openAgentChat(agent: AgentRecord) {
    const existing = chatsRef.current.find((c) => c.agentId === agent.id);
    if (existing) {
      switchToChat(existing);
      return;
    }
    const dedicated: ChatRecord = {
      id: `chat_${agent.id}`,
      title: agent.name,
      sessionId: "",
      messages: [],
      updatedAt: Date.now(),
      model: agent.model ?? undefined,
      env: agent.env ?? undefined,
      agentId: agent.id,
    };
    // An agent's chat id is fixed, so a deleted chat comes back under the same id: stop treating it as deleted.
    deletedChatIdsRef.current.delete(dedicated.id);
    setChats((prev) => normalizeChats([dedicated, ...prev]));
    switchToChat(dedicated);
  }

  useEffect(() => {
    registerNavHandlers({
      openChat: openAgentChat,
      openProfile: () => openPage(PANEL_PATHS.agents),
    });
  });

  // Persist a model change immediately so it survives even without sending.
  function changeModel(model: string) {
    setSelectedModel(model);
    // An agent's chat uses that agent's model; picking one there isn't a general preference.
    if (!activeChat?.agentId) rememberLastModel(model);
    if (activeChatId) {
      setChats((prev) => prev.map((c) => (c.id === activeChatId ? { ...c, model } : c)));
    }
  }

  function renameChat(id: string, title: string) {
    setChats((prev) =>
      prev.map((c) => (c.id === id ? { ...c, title } : c))
    );
  }

  // Called once the user has confirmed (the sidebar asks first).
  function deleteChat(id: string, e?: React.MouseEvent) {
    e?.stopPropagation();
    deletedChatIdsRef.current.add(id);
    const deletedSessionId = chats.find((chat) => chat.id === id)?.sessionId;
    const query = deletedSessionId ? `?session_id=${encodeURIComponent(deletedSessionId)}` : "";
    void fetch(`/chat/history/${id}${query}`, { method: "DELETE" }).catch(() => {
      // The history sync effect will retry deletion for persisted chats.
    });
    setChats((prev) => prev.filter((c) => c.id !== id));
    updateQueue((q) => q.filter((m) => m.chatId !== id));
    setDraft(id, "");
    if (activeChatId === id) {
      setActiveChatId(undefined);
      // leaveChatAddress goes to "/", so show Home rather than a blank new chat.
      if (chatIdFromPath(window.location.pathname) === id) setBlankChat(false);
      leaveChatAddress(id);
    }
    if (artifactsPanel?.sessionId === deletedSessionId) setArtifactsPanel(null);
    const run = runsRef.current.get(id);
    if (run) {
      run.controller.abort();
      runsRef.current.delete(id);
      commitRuns();
    }
  }

  function startNewChat(opts?: { display?: string; context?: string }) {
    setPendingContext(opts?.context);
    // A new chat starts on the model last used, not on the one the chat being left was using.
    setSelectedModel(readLastModel());
    if (!opts?.display) {
      // No id until the first send, so the new-chat draft is shared with Home.
      setActiveChatId(undefined);
      setBlankChat(true);
      navigate(NEW_CHAT_PATH);
      // The composer's focus-on-mount never takes focus from the New chat button just clicked (or a chat's open
      // composer stays mounted): put the caret in it. Not on a phone, where it would pull up the keyboard.
      if (!isMobileRef.current) focusComposerAtEnd(10);
      return;
    }
    const newChatId = crypto.randomUUID();
    setActiveChatId(newChatId);
    const seed: RenderMessage = { role: "assistant", content: opts.display };
    setChats((prev) => [
      {
        id: newChatId,
        title: "SQL result",
        sessionId: "",
        messages: [seed],
        updatedAt: Date.now(),
        env: defaultEnvKeyRef.current,
      },
      ...prev,
    ]);
    setDraft(newChatId, "What would you like to know about this data?");
    navigate(chatPath(newChatId));
  }

  /**
   * Forgets the quick conversation (New, leaving the page). Its server session (history, results, files) is
   * deleted too, unless `keepSession`: it now belongs to the chat it was saved as. The draft is left alone.
   */
  function clearQuickChat(keepSession = false) {
    const run = runsRef.current.get(QUICK_CHAT_ID);
    const sid = run?.sessionId ?? quickChatRef.current.sessionId;
    if (run) {
      // Dropped before the abort, so nothing the stopped run still writes reaches the next conversation.
      runsRef.current.delete(QUICK_CHAT_ID);
      commitRuns();
      run.controller.abort();
    }
    if (sid && !keepSession) {
      void fetch(`/chat/session/${encodeURIComponent(sid)}`, { method: "DELETE", keepalive: true }).catch(() => {});
    }
    updateQueue((q) => q.filter((m) => m.chatId !== QUICK_CHAT_ID));
    setQuickChat({ messages: [] });
    setQuickEpoch((n) => n + 1);
  }
  const clearQuickChatRef = useRef(clearQuickChat);
  clearQuickChatRef.current = clearQuickChat;
  // A reload (or leaving the page) loses the quick chat: its session is deleted on the way out.
  useEffect(() => {
    const onHide = () => {
      const q = quickChatRef.current;
      if (runsRef.current.has(QUICK_CHAT_ID) || q.sessionId || q.messages.length > 0) clearQuickChatRef.current();
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  /**
   * Quick chat's "Save as chat": a regular chat with its messages and session (so the model keeps its context),
   * added to the list through upsertChat like any new chat, titled like one, then opened. From then on it is
   * an ordinary chat on the chat's own model; the quick card closes, empty.
   */
  function saveQuickChat() {
    const { messages, sessionId, prompt, loading: running } = quickTarget;
    if (running || !sessionId || messages.length === 0) return;
    clearQuickChat(true);
    setQuickOpen(false);
    const id = crypto.randomUUID();
    upsertChat(id, sessionId, messages, prompt ?? undefined);
    switchToChat({ id, title: "New chat", sessionId, messages, updatedAt: Date.now(), model: selectedModelRef.current });
    const firstUser = messages.find((m) => m.role === "user" && !m.kind);
    const lastReply = [...messages].reverse().find((m) => m.role === "assistant");
    if (firstUser) {
      const said =
        firstUser.content.trim() ||
        [...(firstUser.attachments ?? []).map((a) => a.name), ...(firstUser.references ?? []).map(refLabel)].join(", ");
      generateTitle(id, said, lastReply?.content ?? "", sessionId);
    }
  }

  // openQuickChat / toggleQuickChat (utils/quickChat.ts) from anywhere, and Cmd+J (Ctrl+J elsewhere, where the
  // browser would open its Downloads page) to show or hide it. A quote becomes a chip in its composer.
  const onQuickChatEventRef = useRef<(detail: QuickChatDetail) => void>(() => {});
  onQuickChatEventRef.current = (detail) => {
    if (detail.action === "toggle" && quickOpenRef.current) {
      setQuickOpen(false);
      return;
    }
    if (detail.quote) addRef(QUICK_CHAT_ID, detail.quote);
    const text = detail.text?.trim();
    if (text) {
      setDrafts((prev) => {
        const cur = prev[QUICK_CHAT_ID] ?? "";
        return { ...prev, [QUICK_CHAT_ID]: cur.trim() ? `${cur}\n\n${text}` : text };
      });
    }
    setQuickOpen(true);
    focusQuickChatComposer();
  };
  useEffect(() => {
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<QuickChatDetail>).detail;
      if (detail) onQuickChatEventRef.current(detail);
    };
    // The Quick chat shortcut (⌘J / Ctrl+J unless changed in Settings → General → Keyboard shortcuts); only a
    // match is taken from the page, and Voice mode's, when one is set, toggles voice mode in the open chat.
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (matchesShortcut(e, readShortcut("quickChat"))) {
        e.preventDefault();
        onQuickChatEventRef.current({ action: "toggle" });
      } else if (matchesShortcut(e, readShortcut("voiceMode"))) {
        e.preventDefault();
        toggleVoiceRef.current();
      }
    };
    window.addEventListener(QUICK_CHAT_EVENT, onEvent);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener(QUICK_CHAT_EVENT, onEvent);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  /** A file the quick chat wrote: there is no Artifacts panel for it (Save as chat to get one), so it downloads. */
  function downloadQuickArtifact(id: string, version: number) {
    const sid = quickTarget.sessionId;
    if (!sid) return;
    const a = document.createElement("a");
    a.href = `/artifact/${encodeURIComponent(id)}/download?session_id=${encodeURIComponent(sid)}&version=${version}`;
    a.click();
  }

  /** Home: the greeting with the large composer and starter prompts. Leaves the chat list alone. */
  function goHome() {
    setPendingContext(undefined);
    setSelectedModel(readLastModel());
    setActiveChatId(undefined);
    setBlankChat(false);
    setActivePanel("chat");
    navigate("/");
    if (!isMobileRef.current) focusComposerAtEnd(10);
  }

  async function sendMessage(
    overrideText?: string,
    // Queued sends and retries carry their chat's state explicitly so this closure's render state is never read.
    continuation?: { chatId: string; sessionId: string | undefined; baseMessages: RenderMessage[]; model?: string },
    // Index of the user message this send replaces; the server truncates from there first.
    rewindIndex?: number,
    kind?: RenderMessage["kind"],
    // Files sent with the message. A composer send takes the composer's; queued sends and edits pass theirs.
    files?: AttachmentRef[],
    // SOPs and tools the message is pointed at; same rule as files.
    refs?: ContextRef[],
    // Which composer and conversation a send without `continuation` belongs to: the chat on screen, or the quick chat.
    target: ChatTarget = mainTarget,
  ) {
    const { draftKey } = target;
    const text = (overrideText ?? drafts[draftKey] ?? "").trim();
    const fromComposer = overrideText === undefined && !continuation;
    const composerFiles = fromComposer ? (fileDraftsRef.current[draftKey] ?? []) : [];
    // Wait for uploads to finish (the send button is disabled meanwhile; this covers Enter).
    if (composerFiles.some((a) => a.status === "uploading")) return;
    const sending = files ?? readyRefs(composerFiles);
    const pointing = refs ?? (fromComposer ? (refDraftsRef.current[draftKey] ?? []) : []);
    if (!text && sending.length === 0 && pointing.length === 0) return;
    if (fromComposer && composerFiles.length > 0) {
      for (const a of composerFiles) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      updateFiles(draftKey, () => []);
    }
    if (fromComposer && pointing.length > 0) updateRefs(draftKey, () => []);
    const chatId = continuation?.chatId ?? target.chatId ?? crypto.randomUUID();
    // The quick chat runs like any chat; what differs: the server picks its model (`quick: true`), it isn't
    // listed (upsertChat keeps it apart), and it never takes over the address, the title or notifications.
    const quick = chatId === QUICK_CHAT_ID;
    // Voice mode's chat (a new chat's first send included): the reply will be read aloud.
    const voice =
      !quick && voiceObserverRef.current !== null &&
      (chatId === voiceChatRef.current || (voiceChatRef.current === null && !continuation && target.chatId === undefined));
    if (deletedChatIdsRef.current.has(chatId)) return;
    // A chat whose messages haven't loaded can't be sent into: the run would start from an empty
    // history and saving it would replace the real one. The composer's Send is disabled until it loads (`sendBlocked`).
    if (chatsRef.current.find((c) => c.id === chatId)?.partial) return;
    // The backend doesn't guard same-session races, and this tab can't see the other run's end state yet.
    if (!continuation && remoteRunningIdsRef.current.has(chatId) && !runsRef.current.get(chatId)?.running) return;
    // One run per chat (the backend doesn't guard same-session races): queue behind it.
    if (runsRef.current.get(chatId)?.running) {
      const queuedFiles = { ...(sending.length > 0 ? { attachments: sending } : {}), ...(pointing.length > 0 ? { references: pointing } : {}) };
      if (continuation) {
        updateQueue((q) => [{ text, chatId, model: continuation.model, ...queuedFiles }, ...q]);
      } else {
        if (overrideText === undefined) setDraft(draftKey, "");
        updateQueue((q) => [...q, { text, chatId, model: selectedModelRef.current, ...queuedFiles }]);
      }
      return;
    }
    // Only a composer send consumes the draft; prompt answers, Continue and queued sends leave it.
    if (overrideText === undefined) setDraft(draftKey, "");

    // The context a new chat was started with (a SQL result) belongs to the main chat's first message.
    const serverText = pendingContext && !continuation && !quick ? `${pendingContext}\n\n${text}` : text;
    if (!continuation && !quick) setPendingContext(undefined);

    const controller = new AbortController();
    const startSessionId = continuation ? continuation.sessionId : target.sessionId;
    const baseMessages = continuation?.baseMessages ?? target.messages;
    const model = quick
      ? undefined
      : continuation
        ? (continuation.model ?? chatsRef.current.find((c) => c.id === chatId)?.model ?? selectedModelRef.current)
        : selectedModelRef.current;
    const env = resolveEnv(chatId);
    // PII mode: a choice made for a chat before its first message (it has no session to hold a switch yet) goes
    // with that message, once. A chat with a session has its switch on the server.
    const piiChoice = !continuation && !quick && !startSessionId ? newChatPiiRef.current : null;
    if (piiChoice !== null) setNewChatPii(null);
    const chatAgentId = chatsRef.current.find((c) => c.id === chatId)?.agentId;
    // What the user last sent with is what a new chat starts on (agent chats use their agent's model).
    if (!continuation && !chatAgentId && !quick) rememberLastModel(model);
    // A voice turn may run on its own model (Settings → Advanced → Voice → Model); the chat keeps its own.
    const runModel = (voice ? voiceObserverRef.current?.model() : undefined) ?? model;
    const turnId = crypto.randomUUID();
    // Typing "continue" at a paused reply is the same action as the Continue button.
    const turnKind = kind ?? (/^continue[.!]?$/i.test(text) && baseMessages.at(-1)?.paused ? "continue" : undefined);

    const initial: RenderMessage[] = [
      // Sending anything resolves the pause, so retire the Continue button.
      ...baseMessages.map((m) => (m.paused ? { ...m, paused: false } : m)),
      { role: "user", content: text, id: turnId, ...(turnKind ? { kind: turnKind } : {}), ...(sending.length > 0 ? { attachments: sending } : {}), ...(pointing.length > 0 ? { references: pointing } : {}) },
      { role: "assistant", content: "", toolCalls: [], ...(chatAgentId ? { agentId: chatAgentId } : {}), meta: { startedAt: Date.now(), model: runModel, env } },
    ];
    // localMessages is always synchronously up to date, unlike React state, which batches
    // token + done events from the same SSE chunk. Persist from it, never from state.
    let localMessages: RenderMessage[] = initial;
    runsRef.current.set(chatId, {
      controller,
      running: true,
      sessionId: startSessionId,
      messages: initial,
      prompt: null,
      contextPct: runsRef.current.get(chatId)?.contextPct,
      env,
      model,
    });
    commitRuns();
    // Ignores updates once this run no longer owns the chat's entry (deleted or replaced).
    const patchRun = (patch: Partial<ChatRun>) => {
      const cur = runsRef.current.get(chatId);
      if (cur?.controller !== controller) return;
      runsRef.current.set(chatId, { ...cur, ...patch });
      commitRuns();
    };
    const updateMessages = (updater: (prev: RenderMessage[]) => RenderMessage[]) => {
      localMessages = updater(localMessages);
      patchRun({ messages: localMessages });
    };
    const patchMeta = (patch: (meta: MessageMeta) => Partial<MessageMeta>) => {
      updateMessages((prev) =>
        prev.map((m, i, arr) => {
          if (i !== arr.length - 1 || m.role !== "assistant") return m;
          const meta = m.meta ?? { startedAt: Date.now() };
          const change = patch(meta);
          // The run is over (every ending sets `finishedAt`): a call the model began but never made didn't run.
          // Subagents still going stopped with the run (the server stops them too).
          const kept = change.finishedAt !== undefined ? settleSubagents(withoutPendingCalls(m)) : m;
          return { ...kept, meta: { ...meta, ...change } };
        })
      );
    };
    let sawFirstOutput = false;
    const markFirstOutput = () => {
      if (sawFirstOutput) return;
      sawFirstOutput = true;
      patchMeta(() => ({ firstTokenAt: Date.now() }));
    };
    // Saves the run into its chat. A quick chat cleared (New) or saved as a chat while this run was going has
    // dropped the run, so a late write from it (its abort, say) must not bring the old conversation back.
    const saveChat = (sid: string, msgs: RenderMessage[], prompt?: PendingPrompt) => {
      if (quick && runsRef.current.get(chatId)?.controller !== controller) return;
      upsertChat(chatId, sid, msgs, prompt);
    };
    // Don't yank the user back if they navigated away while the queue drained. The quick chat stays in its card.
    if (!continuation && !quick) {
      // Voice mode on a new chat stays with it once it has an id (set before the id changes, so it isn't ended).
      if (voice && voiceChatRef.current === null) voiceChatRef.current = chatId;
      // The first message of a blank new chat: its greeting floats away instead of vanishing.
      if (blankChat && displayMessages.length === 0) setHeroExitId(chatId);
      setActiveChatId(chatId);
      // A new chat's first send turns "/" into its URL without adding a history entry. A board's chat keeps the
      // board's address.
      if (activePanelRef.current !== "board") navigate(chatPath(chatId), "replace");
    }

    let currentSessionId = startSessionId;
    let streamPaused = false;
    let hadPrompt = false;
    let aborted = false;
    // Set by `done` or `error`. A stream that closes without either (a server restart mid-run, a server bug
    // that skips `done`) would otherwise leave the reply unsaved, and it blanks out once the run is gone.
    let streamEnded = false;
    // The chat's title was asked for (after the first reply's `reply_done` or the stream's `done`, whichever is first).
    let titled = false;
    let currentPrompt: PendingPrompt | undefined;
    let runError: string | undefined;
    let pauseRounds = 10;
    // The voice bar, while voice mode is still on for this chat. It hears the run as it streams (voice/types.ts):
    // text, tool calls (what a step wrote before one was narration, not the answer), new steps, hand-offs, prompts.
    const voiceListener = () => (voice && voiceChatRef.current === chatId ? voiceObserverRef.current : null);
    voiceListener()?.begin();

    // A stored chat's revision as this tab holds it; none for a new chat or the quick chat.
    const baseRevision = !quick && startSessionId ? revisionsRef.current.get(chatId) : undefined;
    // Set when the server refused the send because the chat changed elsewhere: it is reloaded, nothing is saved.
    let staleChat: ChatRecord | null = null;
    try {
      const resp = await fetch("/chat/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: serverText,
          ...(turnKind === "continue" ? { continue: true } : {}),
          session_id: startSessionId,
          // PII mode as chosen for a chat that has no session yet (the server remembers it for the session it makes).
          ...(piiChoice !== null ? { pii: piiChoice } : {}),
          model: runModel,
          turn_id: turnId,
          // The server runs it on the low model tier and never auto-routes it or adds agent follow-ups.
          ...(quick ? { quick: true } : {}),
          // Voice mode: the turn's context asks for a reply that reads well aloud (agent-core turn-context.ts).
          ...(voice ? { voice: true } : {}),
          // Setup's "Start chatting": the server tells this first turn what is set up (setup/intro.ts).
          ...(takeIntro(!startSessionId && !quick) ? { intro: true } : {}),
          ...(env ? { env } : {}),
          ...(chatAgentId ? { agent_id: chatAgentId } : {}),
          // The quick chat isn't stored on the server, so an edit or retry sends the messages it rewinds.
          ...(rewindIndex !== undefined
            ? {
                rewind: quick
                  ? { index: rewindIndex, messages: quickMessagesRef.current.map(({ role, content, id }) => ({ role, content, ...(id ? { id } : {}) })) }
                  : { chat_id: chatId, index: rewindIndex, ...(baseRevision !== undefined ? { base_revision: baseRevision } : {}) },
              }
            : {}),
          // The revision of the copy this is sent from: refused (409 `stale`) when a turn was written elsewhere since.
          ...(baseRevision !== undefined ? { base_revision: baseRevision } : {}),
          ...(sending.length > 0 ? { attachments: sending.map((a) => a.id) } : {}),
          ...(pointing.length > 0 ? { references: pointing.map(refForServer) } : {}),
        }),
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) {
        const detail = (await resp.json().catch(() => null)) as { error?: string; code?: string; chat?: ChatRecord } | null;
        if (resp.status === 409 && detail?.code === "stale" && detail.chat && !quick) {
          staleChat = detail.chat;
          throw new Error(detail.error ?? "This chat changed elsewhere.");
        }
        throw new Error(detail?.error ?? `HTTP ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split("\n");
        // Last element is a potentially incomplete line — keep it in the buffer
        sseBuffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const event = JSON.parse(line.slice(6)) as SSEEvent & {
              name?: string;
              args?: Record<string, unknown>;
            };

            if (event.type === "chat_revision" && event.chat_id && typeof event.revision === "number") {
              // This edit or retry cut the stored chat: the saves that follow name the revision it left.
              revisionsRef.current.set(event.chat_id, event.revision);
            } else if (event.type === "session" && event.session_id) {
              currentSessionId = event.session_id;
              patchRun({ sessionId: event.session_id });
              saveChat(event.session_id, localMessages);
              // The new chat's PII choice is now its session's switch; the header reads it from there on.
              if (piiChoice !== null && !startSessionId) rememberChatPii(event.session_id, env, piiChoice);
            } else if (event.type === "pii" && event.pii) {
              // PII mode: what was masked for this reply, kept with it (its details card shows it).
              const stats = event.pii;
              patchMeta((meta) => ({ pii: mergePiiStats(meta.pii, stats) }));
            } else if (event.type === "tool_pick" && event.content) {
              // The decision model couldn't pick this reply's tools; its details card says why.
              const reason = event.content;
              patchMeta(() => ({ toolPick: reason }));
            } else if (event.type === "agent" && event.agent_id) {
              const respondingAgentId = event.agent_id;
              updateMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last && last.role === "assistant") {
                  // `routed`: why this agent answers (its chat, a tag, auto-routing); the reply's details show it.
                  updated[updated.length - 1] = {
                    ...last,
                    agentId: respondingAgentId,
                    ...(event.routed && last.meta ? { meta: { ...last.meta, routed: event.routed } } : {}),
                  };
                }
                return updated;
              });
            } else if (event.type === "agent_turn_start" && event.agent_id) {
              const nextAgentId = event.agent_id;
              // The reply before a hand-off is final: voice mode finishes saying it, then speaks the next agent's.
              voiceListener()?.handOff();
              updateMessages((prev) => [
                ...prev,
                {
                  role: "assistant",
                  content: "",
                  toolCalls: [],
                  agentId: nextAgentId,
                  meta: { startedAt: Date.now(), model: runModel, env, ...(event.routed ? { routed: event.routed } : {}) },
                },
              ]);
            } else if (event.type === "iter_start") {
              voiceListener()?.stepStart();
              updateMessages((prev) => {
                const updated = [...prev];
                // A call the model began but never made is not part of the step.
                const last = { ...withoutPendingCalls(updated[updated.length - 1]) };
                const hasTurnContent = last.content.trim() || (last.toolCalls ?? []).length > 0;
                if (hasTurnContent) {
                  last.turns = [...(last.turns ?? []), { thinking: last.content, toolCalls: last.toolCalls ?? [] }];
                  last.content = "";
                  last.toolCalls = [];
                }
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === "token" && event.content) {
              markFirstOutput();
              voiceListener()?.token(event.content);
              updateMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                updated[updated.length - 1] = { ...last, content: last.content + event.content };
                return updated;
              });
            } else if (event.type === "tool_pending" && event.name) {
              // The model has begun writing a call: its step shows now, while the arguments are still streaming,
              // and what the step wrote so far is narration (MessageList files it under the step).
              markFirstOutput();
              voiceListener()?.toolStart();
              const name = event.name;
              const title = event.title;
              updateMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.toolCalls = addPendingCall(last.toolCalls ?? [], name, title);
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === "tool_start" && event.name) {
              markFirstOutput();
              voiceListener()?.toolStart();
              const name = event.name;
              const args = event.args ?? {};
              updateMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                last.toolCalls = startCall(last.toolCalls ?? [], name, args);
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === "subagent" && event.subagent) {
              // A subagent of the running spawn_subagents_tool call made progress: its row in the step updates.
              // Subagents work in the background, so the call may sit in an earlier step of the reply by now.
              const update = event.subagent;
              updateMessages((prev) => {
                const updated = [...prev];
                updated[updated.length - 1] = applySubagentUpdate(updated[updated.length - 1], update);
                return updated;
              });
            } else if (event.type === "tool_result" && event.name) {
              const name = event.name;
              const content = event.content ?? "";
              if (name === "save_sop_tool") {
                void refreshSops();
                publish({ kind: "changed", topic: "sops" });
              }
              if (name === "save_skill_tool") {
                void refreshSkills();
                publish({ kind: "changed", topic: "skills" });
              }
              if (name === "remember_tool" || name === "forget_tool") {
                void refreshMemories();
                publish({ kind: "changed", topic: "memory" });
              }
              if (name === "save_knowledge_tool" || name === "delete_knowledge_tool") {
                void refreshKnowledge();
                publish({ kind: "changed", topic: "memory" });
              }
              // The Agents page has no refresh button, so an agent saved from a chat must show up by itself.
              if (name === "save_agent_tool") {
                void refreshAgents();
                publish({ kind: "changed", topic: "agents" });
              }
              // A bite saved from the chat: this tab's matcher re-reads at once, so its underlines appear in this very
              // reply, and other tabs hear of it (reloadBites publishes; a save through /chat/ isn't a sync topic).
              if (name === "save_bite_tool" && savedBite(content)) void reloadBites();
              // A file written or a result stored: the Artifacts count and panel pick it up now, not at run end.
              if (/\[rye:(artifact|result):/.test(content)) chatArtifacts.refresh();
              updateMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                const toolCalls = [...(last.toolCalls ?? [])];
                const idx = [...toolCalls].reverse().findIndex(
                  (tc) => tc.name === name && tc.result === undefined
                );
                if (idx !== -1)
                  toolCalls[toolCalls.length - 1 - idx] = {
                    ...toolCalls[toolCalls.length - 1 - idx],
                    result: content,
                  };
                last.toolCalls = toolCalls;
                updated[updated.length - 1] = last;
                return updated;
              });
            } else if (event.type === "usage" && event.context_pct !== undefined) {
              patchRun({ contextPct: event.context_pct });
              patchMeta((meta) => ({
                inputTokens: (meta.inputTokens ?? 0) + (event.input_tokens ?? 0),
                outputTokens: (meta.outputTokens ?? 0) + (event.output_tokens ?? 0),
                llmCalls: (meta.llmCalls ?? 0) + 1,
                // Older servers omit cost_usd entirely; only a null means "no pricing for this model".
                ...(typeof event.cost_usd === "number"
                  ? { costUsd: (meta.costUsd ?? 0) + event.cost_usd }
                  : event.cost_usd === null
                    ? { unpricedCalls: (meta.unpricedCalls ?? 0) + 1 }
                    : {}),
                model: event.model ?? meta.model,
                provider: event.provider ?? meta.provider,
                // A task run's effort (its priority), as the server's own copy of the reply records it (applyRunEvent).
                ...(typeof event.effort === "string" && event.effort ? { effort: event.effort } : {}),
              }));
            } else if (event.type === "iter_summary" && event.content) {
              // Attach the LLM-generated summary to the most recent completed turn
              updateMessages((prev) => {
                const updated = [...prev];
                const last = { ...updated[updated.length - 1] };
                const turns = [...(last.turns ?? [])];
                if (turns.length > 0) {
                  turns[turns.length - 1] = { ...turns[turns.length - 1], summary: event.content };
                  last.turns = turns;
                  updated[updated.length - 1] = last;
                }
                return updated;
              });
            } else if (event.type === "prompt" && event.prompt_type && event.question && event.live && event.prompt_subagent) {
              // A subagent's question (its MCP approval): the run goes on while it waits, so it neither ends the run
              // nor is saved with the chat; it is answered at /chat/approvals/:id and closed by `prompt_closed`.
              const live: PendingPrompt = {
                id: event.prompt_id ?? crypto.randomUUID(),
                type: event.prompt_type,
                question: event.question,
                options: event.options,
                live: true,
                subagent: event.prompt_subagent,
                ...(event.prompt_pii ? { pii: event.prompt_pii } : {}),
                ...(event.prompt_tool ? { tool: event.prompt_tool } : {}),
              };
              patchRun({ prompt: live });
            } else if (event.type === "prompt_closed" && event.prompt_id) {
              if (runsRef.current.get(chatId)?.prompt?.id === event.prompt_id) patchRun({ prompt: null });
            } else if (event.type === "prompt" && event.prompt_type && event.question) {
              hadPrompt = true;
              currentPrompt = {
                id: event.prompt_id ?? crypto.randomUUID(),
                type: event.prompt_type,
                question: event.question,
                options: event.options,
                ...(event.multi_select ? { multiSelect: true } : {}),
                ...(event.prompt_pii ? { pii: event.prompt_pii } : {}),
                ...(event.prompt_tool ? { tool: event.prompt_tool } : {}),
              };
              patchRun({ prompt: currentPrompt });
              voiceListener()?.prompt(currentPrompt);
              // Start the history sync immediately rather than waiting for the
              // trailing done event; this makes a prompt durable once rendered.
              saveChat(currentSessionId ?? chatId, localMessages, currentPrompt);
            } else if (event.type === "pause") {
              streamPaused = true;
              const rounds = event.rounds ?? 10;
              pauseRounds = rounds;
              updateMessages((prev) =>
                prev.map((m, i, arr) => (i === arr.length - 1 ? { ...m, paused: true, pause: { rounds } } : m))
              );
            } else if (event.type === "env_changed" && event.env_key) {
              setChatEnv(chatId, event.env_key);
            } else if (event.type === "goal" && event.goal !== undefined) {
              if (chatId !== QUICK_CHAT_ID) setChatGoal(chatId, event.goal);
            } else if (event.type === "error") {
              const errMsg = (event as { error?: string }).error ?? "Unknown error";
              runError = errMsg;
              patchMeta(() => ({ finishedAt: Date.now(), status: "error", error: errMsg }));
              // The stream ends after an error without a `done` event, so persist
              // the error into the chat record — otherwise reload shows empty history.
              streamEnded = true;
              saveChat(currentSessionId ?? chatId, localMessages);
            } else if (event.type === "reply_done" || event.type === "done") {
              // `reply_done`: this reply is finished while the server decides whether another agent follows up, so
              // it stops looking like it is still being written and is saved now; `done` ends the stream.
              if (event.type === "done") streamEnded = true;
              else voiceListener()?.handOff();
              // A reply already finished by its `reply_done` keeps that time (the follow-up check isn't its work).
              patchMeta((meta) => ({ finishedAt: meta.finishedAt ?? Date.now(), status: "done" }));
              const msgs = streamPaused ? markLastPaused(localMessages) : localMessages;
              saveChat(currentSessionId!, msgs, currentPrompt);
              // Generate an AI title after the very first exchange (a quick chat gets one when it is saved as a chat)
              const userMsgs = msgs.filter((m) => m.role === "user" && !m.kind);
              const asstMsgs = msgs.filter((m) => m.role === "assistant");
              if (!titled && !turnKind && !chatAgentId && !quick && userMsgs.length === 1) {
                titled = true;
                // A message of only files is titled from their names.
                const first = userMsgs[0];
                const said =
                  first.content.trim() ||
                  [...(first.attachments ?? []).map((a) => a.name), ...(first.references ?? []).map(refLabel)].join(", ");
                generateTitle(chatId, said, asstMsgs[asstMsgs.length - 1]?.content ?? "", currentSessionId);
              }
            }
          } catch {
            // ignore parse errors
          }
        }
      }
      // Closed without `done` or `error` (and not by a prompt, which saves itself): keep what streamed.
      if (!streamEnded && !hadPrompt && !deletedChatIdsRef.current.has(chatId) && localMessages.length > 0) {
        patchMeta(() => ({ finishedAt: Date.now(), status: streamPaused ? "done" : "stopped" }));
        saveChat(currentSessionId ?? chatId, streamPaused ? markLastPaused(localMessages) : localMessages, currentPrompt);
      }
    } catch (err) {
      if (staleChat) {
        // Sent from a copy that missed a turn written elsewhere (the CLI): nothing ran. The chat is reloaded, and
        // what was sent goes back in the composer to send again (before anything typed since).
        aborted = true;
        const run = runsRef.current.get(chatId);
        if (run?.controller === controller) {
          runsRef.current.delete(chatId);
          commitRuns();
        }
        takeStoredChat(staleChat);
        if (fromComposer || overrideText === undefined) {
          setDrafts((prev) => {
            const cur = prev[draftKey] ?? "";
            return { ...prev, [draftKey]: cur.trim() ? `${text}\n\n${cur}` : text };
          });
          if (sending.length > 0) updateFiles(draftKey, (items) => [...items, ...sentAsPending(sending)].slice(0, MAX_ATTACHMENTS));
          for (const ref of pointing) addRef(draftKey, ref);
        }
        showTaskToast({
          key: `stale-${chatId}`,
          icon: "alert",
          title: "This chat changed elsewhere",
          detail: "It was reloaded with the new messages. Your message is back in the box to send again.",
          actions: [],
          timeoutMs: 8_000,
        });
      } else if (err instanceof Error && err.name === "AbortError") {
        aborted = true;
        patchMeta(() => ({ finishedAt: Date.now(), status: "stopped" }));
        // Persist whatever was streamed before the user hit stop
        if (!deletedChatIdsRef.current.has(chatId) && localMessages.length > 0 && currentSessionId) {
          saveChat(currentSessionId, localMessages);
        }
      } else {
        const errMsg = err instanceof Error ? err.message : String(err);
        runError = errMsg;
        patchMeta(() => ({ finishedAt: Date.now(), status: "error", error: errMsg }));
        saveChat(currentSessionId ?? chatId, localMessages);
      }
    } finally {
      // Voice mode hears how the run ended: the last sentence is said (done), or the pause, or the failure.
      const voiceBar = deletedChatIdsRef.current.has(chatId) ? null : voiceListener();
      if (voiceBar) {
        if (aborted || (!streamEnded && !hadPrompt)) voiceBar.ended({ kind: "stopped" });
        else if (hadPrompt) voiceBar.ended({ kind: "prompt" });
        else if (runError !== undefined) voiceBar.ended({ kind: "error", error: runError });
        else if (streamPaused) voiceBar.ended({ kind: "paused", rounds: pauseRounds });
        else voiceBar.ended({ kind: "done" });
      }
      // A turn followed in a background run's chat: its end here is the turn's end, ahead of the server's own word.
      settleServerRun(chatId);
      const owned = runsRef.current.get(chatId);
      if (owned?.controller === controller) {
        // A run that ended on a prompt stays visible so the PromptWidget renders until answered.
        if (hadPrompt) runsRef.current.set(chatId, { ...owned, running: false });
        else runsRef.current.delete(chatId);
        commitRuns();
      }
      const deleted = deletedChatIdsRef.current.has(chatId);
      if (!aborted && !deleted && !quick && !isOnScreen(chatId)) {
        setChats((prev) => prev.map((c) => (c.id === chatId && !c.unread ? { ...c, unread: true } : c)));
      }
      // Drain this chat's queue only; other chats drain when their own runs finish.
      // Not after a refused stale send either: the queue's messages were written against the copy just replaced.
      const next = deleted || hadPrompt || staleChat ? undefined : messageQueueRef.current.find((m) => m.chatId === chatId);
      if (next) {
        updateQueue((q) => q.filter((m) => m !== next));
        const baseMessages = streamPaused ? markLastPaused(localMessages) : localMessages;
        void sendMessage(next.text, { chatId, sessionId: currentSessionId, baseMessages, model: next.model }, undefined, undefined, next.attachments, next.references);
      } else if (!aborted && !deleted && !quick && chatsRef.current.find((c) => c.id === chatId)?.kind !== "run") {
        // Once per run (after any agent hand-offs), from the tab that ran it; a queued follow-up notifies when it ends.
        // Not for the quick chat, which has no chat to open from a notification, nor for a background run, whose
        // server says how each turn ended to every tab (TaskToasts).
        void notifyRunEnd({
          chatId,
          title: (chatAgentId ? agentById.get(chatAgentId)?.name : undefined) ?? chatsRef.current.find((c) => c.id === chatId)?.title,
          messages: localMessages,
          prompt: currentPrompt,
          startedAt: initial.at(-1)?.meta?.startedAt,
        });
      }
    }
  }

  // Retry and edit: drop the user message at `index` and everything after it, then send `text` in its place.
  // A retry keeps the files and references the message was sent with; an edit sends what its box holds (`edited`).
  function resubmitFrom(
    index: number,
    text: string,
    target: ChatTarget = mainTarget,
    edited?: { files: AttachmentRef[]; refs: ContextRef[] },
  ) {
    const { chatId, messages } = target;
    const trimmed = text.trim();
    const files = edited?.files ?? messages[index]?.attachments ?? [];
    const refs = edited?.refs ?? messages[index]?.references ?? [];
    // runsRef is set synchronously by sendMessage, so it also blocks a same-frame double click.
    if (
      (!trimmed && files.length === 0 && refs.length === 0) || !chatId || runsRef.current.get(chatId)?.running ||
      messageQueueRef.current.some((m) => m.chatId === chatId)
    ) return;
    if (messages[index]?.role !== "user" || messages[index].kind) return;
    void sendMessage(
      trimmed,
      {
        chatId,
        sessionId: target.sessionId,
        baseMessages: messages.slice(0, index),
        model: selectedModelRef.current,
      },
      index,
      undefined,
      files,
      refs,
    );
  }

  function answerPrompt(answer: string, target: ChatTarget = mainTarget) {
    // A subagent's question is answered in place: the run is still going, and only that subagent waits for it.
    const asked = target.prompt;
    if (asked?.live && asked.subagent) {
      dismissPrompt(target.chatId);
      void fetch(`/chat/approvals/${encodeURIComponent(asked.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer, session_id: target.sessionId ?? undefined }),
      }).catch(() => {});
      return;
    }
    const kind = target.prompt && isPermissionPrompt(target.prompt) ? "approval" : "answer";
    dismissPrompt(target.chatId);
    void sendMessage(answer, undefined, undefined, kind, undefined, undefined, target);
  }

  // The agent's question is answered (by a pick or by the next message): hide it.
  function dismissPrompt(chatId = activeChatId) {
    if (!chatId) return;
    const run = runsRef.current.get(chatId);
    if (run) {
      runsRef.current.set(chatId, { ...run, prompt: null });
      commitRuns();
    }
    if (chatId === QUICK_CHAT_ID) {
      setQuickChat((q) => (q.prompt ? { ...q, prompt: undefined } : q));
      return;
    }
    setChats((prev) => prev.map((chat) =>
      chat.id === chatId ? { ...chat, pendingPrompt: undefined } : chat
    ));
  }

  // While the agent waits on a question, the composer answers it; a permission prompt reads a typed reply as a denial.
  const promptPendingFor = (target: ChatTarget) =>
    !target.loading && target.prompt ? (isPermissionPrompt(target.prompt) ? "approval" as const : "question" as const) : undefined;
  const composerPrompt = promptPendingFor(mainTarget);
  function sendFromComposer(target: ChatTarget = mainTarget) {
    const { draftKey } = target;
    const text = (drafts[draftKey] ?? "").trim();
    if (promptPendingFor(target) !== "question" || !text) return void sendMessage(undefined, undefined, undefined, undefined, undefined, undefined, target);
    // With files or SOPs/tools picked, the reply is a full message (it still answers the question):
    // an inline answer can't carry them.
    const files = fileDrafts[draftKey] ?? [];
    if (files.length > 0 || (refDrafts[draftKey] ?? []).length > 0) {
      if (files.some((a) => a.status === "uploading")) return;
      dismissPrompt(target.chatId);
      return void sendMessage(undefined, undefined, undefined, undefined, undefined, undefined, target);
    }
    setDraft(draftKey, "");
    answerPrompt(text, target);
  }

  /**
   * Starts voice mode in the open chat. From Home (the large composer) it runs in a chat laid out like any other:
   * a blank new chat, or the empty agent chat on screen.
   */
  function startVoice() {
    const fromHome = displayMessages.length === 0 && !blankChat;
    if (fromHome) {
      if (activeChatId) setBlankChat(true);
      else startNewChat();
    }
    voiceChatRef.current = activeChatId ?? null;
    setVoiceOn(true);
  }
  // Only where the composer is the plain chat's (not a code chat, Settings, or a chat still loading).
  toggleVoiceRef.current = () => {
    if (voiceOn) return setVoiceOn(false);
    if (activePanel !== "chat" || KindView || activeNeedsLoad) return;
    startVoice();
  };

  // The "/" menu's app actions (MessageInput's `slash`): one object for the life of the page, calling the latest
  // functions through a ref, so typing a command doesn't rebuild the menu.
  const slashActionsRef = useRef({ newChat: () => startNewChat() });
  slashActionsRef.current = { newChat: () => startNewChat() };
  const mainSlash = useMemo(
    () => ({
      goal: true,
      newChat: () => slashActionsRef.current.newChat(),
      quickChat: () => openQuickChat(),
    }),
    [],
  );
  // Quick chat: lists and files, but nothing that leaves the card (⌘K opens search from anywhere).
  const quickSlash = useMemo(() => ({}), []);
  // ⌘K's composer: /goal, SOPs, tools, tasks, agents and files, but nothing that would leave the dialog.
  const searchComposeSlash = useMemo(() => ({ goal: true }), []);

  /**
   * Enter in ⌘K's composer: a new chat, exactly as sending from /new (the model a new chat starts on, a new id, the
   * address replaced by the chat's), then the dialog closes onto it with the reply streaming and focus in its composer.
   */
  function sendFromSearch() {
    const files = fileDraftsRef.current[SEARCH_COMPOSE_DRAFT] ?? [];
    if (files.some((a) => a.status === "uploading")) return;
    const hasText = (drafts[SEARCH_COMPOSE_DRAFT] ?? "").trim().length > 0;
    if (!hasText && !files.some((a) => a.status === "ready") && !(refDraftsRef.current[SEARCH_COMPOSE_DRAFT]?.length)) return;
    startNewChat();
    setActivePanel("chat");
    // The model picked here, else what startNewChat puts in the picker; read by sendMessage before the next render.
    selectedModelRef.current = searchModel ?? readLastModel();
    setSearchModel(undefined);
    void sendMessage(undefined, undefined, undefined, undefined, undefined, undefined, {
      chatId: undefined,
      draftKey: SEARCH_COMPOSE_DRAFT,
      messages: [],
      sessionId: undefined,
      prompt: null,
      loading: false,
    });
    setSearchOpen(false);
    focusComposerAtEnd();
  }

  // Edit on a queued message: out of the queue and back into the composer it came from, text (before anything
  // typed since), files and references, to send again when ready.
  function takeBackQueued(item: QueuedMessage, key: string) {
    updateQueue((q) => q.filter((m) => m !== item));
    const cur = drafts[key] ?? "";
    setDraft(key, cur.trim() ? `${item.text}\n\n${cur}` : item.text);
    if (item.attachments?.length) updateFiles(key, (items) => [...items, ...sentAsPending(item.attachments!)].slice(0, MAX_ATTACHMENTS));
    for (const ref of item.references ?? []) addRef(key, ref);
  }

  return (
    <SidebarControlContext.Provider value={sidebarControl}>
    <div className="app">
      {(isMobile || sidebarOpen) && (
        <Sidebar
          // A board's chat lives on its board's page, not in the sidebar's Chats (it stays in `chats`: a chat missing
          // from that list is deleted on the server).
          chats={sidebarChats}
          folders={chatFolders.folders}
          onCreateFolder={chatFolders.createFolder}
          onRenameFolder={chatFolders.renameFolder}
          onDeleteFolder={chatFolders.deleteFolder}
          onMoveChats={chatFolders.moveChats}
          activeChatId={activeChatId}
          runningChatIds={sidebarRunningIds}
          onNewChat={fromDrawer(() => { startNewChat(); setActivePanel("chat"); })}
          onClose={() => (isMobile ? closeDrawer() : collapseSidebar())}
          motion={isMobile ? null : sidebarMotion}
          onMotionEnd={endSidebarMotion}
          onSwitch={fromDrawer(switchToChat)}
          onOpenSearch={fromDrawer(() => setSearchOpen(true))}
          chatsLoading={!chatsHydrated}
          onDelete={deleteChat}
          onRename={renameChat}
          onOpenHome={fromDrawer(goHome)}
          onOpenSops={fromDrawer(() => openPage(PANEL_PATHS.sops))}
          onOpenMemory={fromDrawer(() => openPage(PANEL_PATHS.memory))}
          onOpenTasks={fromDrawer(() => openPage(PANEL_PATHS.tasks))}
          onNewBoard={fromDrawer(() => void newBoard())}
          // Each board is a row of the chat list; its chat stays out of `chats` above but in App's list.
          onOpenBoard={fromDrawer((id: string) => openPage(boardPath(id)))}
          activeBoardId={activePanel === "board" ? boardId : null}
          boardChats={boardChats}
          onBoardDeleted={(id) => {
            // Its chat is a plain chat now (the server cleared its board): read the list so it shows among the chats.
            void refreshChats();
            if (activePanelRef.current === "board" && boardId === id) goHome();
          }}
          onBoardRestored={() => void refreshChats()}
          onOpenNotes={fromDrawer(() => openPage(NOTES_PATH))}
          onOpenNote={fromDrawer((path: string) => openPage(notePagePath(path)))}
          activeNotePath={activePanel === "notes" ? notePath : null}
          onOpenAgents={fromDrawer(() => openPage(PANEL_PATHS.agents))}
          // Settings opens on its first page (General), not the last one visited (the user found that confusing).
          onOpenSettings={fromDrawer(() => openPage(settingsPath()))}
          onOpenChat={fromDrawer((chatId: string, title: string) => void openChatById(chatId, title))}
          activePanel={activePanel === "chat" && !activeChatId && !blankChat ? "home" : activePanel}
          drawer={isMobile ? { open: drawerOpen } : undefined}
        />
      )}
      {isMobile && (
        <div
          className={`sidebar-scrim${drawerOpen ? " is-open" : ""}`}
          aria-hidden="true"
          onClick={() => closeDrawer()}
        />
      )}
      <div className="main" ref={mainRef}>
        {activePanel === "home" ? (
          <SkillPanel />
        ) : activePanel === "sops" ? (
          <SopPanel
            openId={sopId}
            onOpenChange={(id, replace) => {
              setSopId(id);
              navigate(id === null ? PANEL_PATHS.sops : sopPath(id), replace ? "replace" : "push");
            }}
          />
        ) : activePanel === "memory" ? (
          <MemoryPanel />
        ) : activePanel === "tasks" ? (
          <TasksPanel />
        ) : activePanel === "notes" ? (
          <React.Suspense fallback={<div className="sop-panel" />}>
            <NotesPage
              path={notePath}
              focus={noteFocus}
              onNavigate={(path, mode) => {
                setNotePath(path);
                navigate(notePagePath(path), mode ?? "push");
              }}
            />
          </React.Suspense>
        ) : activePanel === "agents" ? (
          <AgentPanel onOpenAgentChat={openAgentChat} />
        ) : activePanel === "settings" ? (
          <SettingsPanel
            tab={settingsTab}
            onTabChange={(tab) => openPage(settingsPath(tab))}
            focusTool={focusTool}
            reloadKey={settingsKey}
            folders={chatFolders.folders}
            chats={chats}
            onCreateFolder={chatFolders.createFolder}
            onMoveChats={chatFolders.moveChats}
          />
        ) : activeChat && KindView && activePanel !== "board" ? (
          <KindView
            key={activeChat.id}
            chat={activeChat}
            onNewChat={startNewChat}
            composer={{
              input,
              onInput: setInput,
              attachments: draftFiles,
              onAddFiles: (files) => addFiles(draftKey, files),
              onRemoveAttachment: (key) => removeFile(draftKey, key),
              clearAttachments: () => updateFiles(draftKey, (items) => {
                for (const a of items) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
                return [];
              }),
              references: draftRefs,
              onRemoveReference: (key) => removeRef(draftKey, key),
              clearReferences: () => updateRefs(draftKey, () => []),
            }}
          />
        ) : (
          // On a board's page (`/boards/<id>`) the conversation below is its docked chat, in the board's right column;
          // the column waits until the open chat is the board's. Anywhere else BoardDock is just its children.
          <BoardDock
            board={activePanel === "board" ? boardId : null}
            chatReady={!!boardChatId && activeChatId === boardChatId}
            onChat={(chatId) => void showBoardChat(chatId)}
            onSelectCards={selectBoardCards}
            agentName={(id) => agentById.get(id)?.name}
            // The board's top bar is this chat's own header (BoardFrame draws it with the board's name, History and
            // the board's ⋯ rows): the same props as the ChatHeader below.
            header={{
              displaySessionId,
              contextPct,
              artifactCount,
              artifactsOpen: !!artifactsPanel && artifactsPanel.sessionId === displaySessionId,
              onToggleArtifacts: () => {
                if (!displaySessionId) return;
                if (artifactsPanel && artifactsPanel.sessionId === displaySessionId) dismissArtifacts();
                else setArtifactsPanel({ sessionId: displaySessionId, view: { kind: "list" } });
              },
              onHandoff: displaySessionId ? () => void sendMessage(HANDOFF_PROMPT) : undefined,
              onFind: showsChat && displayMessages.length > 0 ? () => chatFind.open() : undefined,
              pii: chatPii.available ? { enabled: chatPii.state.enabled, fromDefault: chatPii.state.source === "environment", onChange: chatPii.set } : undefined,
              env: { value: pickerEnvKey, onChange: changeEnv },
            }}
          >
        {/* On a board's page BoardFrame draws this chat's header (with the board's additions) across the page. */}
        {activePanel !== "board" && <ChatHeader
          chatTitle={activeChat?.title}
          activeAgent={activeChat?.agentId ? agentById.get(activeChat.agentId) : undefined}
          displaySessionId={displaySessionId}
          contextPct={contextPct}
          artifactCount={artifactCount}
          artifactsOpen={!!artifactsPanel && artifactsPanel.sessionId === displaySessionId}
          onToggleArtifacts={() => {
            if (!displaySessionId) return;
            if (artifactsPanel && artifactsPanel.sessionId === displaySessionId) dismissArtifacts();
            else setArtifactsPanel({ sessionId: displaySessionId, view: { kind: "list" } });
          }}
          onHandoff={displaySessionId ? () => void sendMessage(HANDOFF_PROMPT) : undefined}
          onFind={showsChat && !KindView && displayMessages.length > 0 ? () => chatFind.open() : undefined}
          titleExtra={
            activeChat?.kind === "run" ? <TaskChatBadge chatId={activeChatId} chatTitle={activeChat.title} />
            : activeChat?.boardId ? <BoardChatBadge boardId={activeChat.boardId} />
            : undefined
          }
          pii={chatPii.available ? { enabled: chatPii.state.enabled, fromDefault: chatPii.state.source === "environment", onChange: chatPii.set } : undefined}
          env={{ value: pickerEnvKey, onChange: changeEnv }}
        />}
        {displayMessages.length === 0 && !blankChat && !activeNeedsLoad && activePanel !== "board" ? (
          <div className="chat-home">
            <div className="chat-home-inner">
              <ChatHero agent={activeChat?.agentId ? agentById.get(activeChat.agentId) : undefined} />
              <MessageInput
                variant="hero"
                slash={mainSlash}
                chatId={activeChatId}
                // Voice mode runs in a chat laid out like any other (composer docked): a blank new chat, or this empty agent chat.
                onVoiceMode={startVoice}
                input={input}
                loading={loading}
                isViewingInflight={isViewingInflight}
                onStop={stopActiveRun}
                currentModel={selectedModel}
                onModelChange={changeModel}
                activeAgentId={activeChat?.agentId}
                onSelectAgent={(agent) => {
                  if (agent) openAgentChat(agent);
                  // Back to plain Rye: stay on Home.
                  else goHome();
                }}
                onInput={setInput}
                onSend={() => void sendMessage()}
                attachments={draftFiles}
                onAddFiles={(files) => addFiles(draftKey, files)}
                onRemoveAttachment={(key) => removeFile(draftKey, key)}
                references={draftRefs}
                onAddReference={(ref) => addRef(draftKey, ref)}
                onRemoveReference={(key) => removeRef(draftKey, key)}
              />
              {/* Home only (not an agent's empty chat): what is due today, if anything is. */}
              {!activeChat && <HomeToday />}
              <ChatExamples onSelect={setInput} />
            </div>
          </div>
        ) : (
          <>
        <div className="chat-stage">
        {/* A blank new chat shows the greeting where the messages will be; the first message floats it away. */}
        {((displayMessages.length === 0 && !activeNeedsLoad) || (heroExitId !== null && heroExitId === activeChatId)) && (
          <div className={`chat-blank-hero${displayMessages.length > 0 ? " is-leaving" : ""}`} aria-hidden={displayMessages.length > 0}>
            <ChatHero agent={activeChat?.agentId ? agentById.get(activeChat.agentId) : undefined} />
          </div>
        )}
        <ArtifactsPanelContext.Provider value={artifactsControl}>
        {/* "Add as task" on replies and selections, linked back to this chat (components/tasks/addAsTask.tsx). */}
        <TaskSourceContext.Provider value={taskSource}>
        {/* "Pin to board" on results, tables, charts and selections: a chat that isn't a board's own. */}
        <BoardPinContext.Provider value={activePanel === "board" ? null : pinSource}>
        {activeNeedsLoad && displayMessages.length === 0 ? (
          // Its messages are being fetched: placeholders where they will be (or a quiet error with Retry), with the
          // header and the composer in place around them. Messages this tab already had stay on screen instead.
          <ChatSkeleton
            messageCount={activeChat?.messageCount}
            assistantName={activeChat?.agentId ? agentById.get(activeChat.agentId)?.name : undefined}
            error={chatLoadError === activeChatId}
            onRetry={() => setLoadAttempt((n) => n + 1)}
          />
        ) : (
        <MessageList
          messages={displayMessages}
          chatId={activeChatId}
          enableQuoteActions
          focusMessage={focusMessage && focusMessage.chatId === activeChatId ? focusMessage : undefined}
          find={chatFind.view}
          sessionId={displaySessionId ?? ""}
          loading={loading}
          isViewingInflight={isViewingInflight || remoteRunning}
          onNewChat={startNewChat}
          onOpenArtifact={(id, version) => artifactsControl?.openFile(id, version)}
          onContinue={() => sendMessage("continue", undefined, undefined, "continue")}
          // A background run's messages are the server's: there is no editing or retrying one (it refuses a rewind).
          // Nor while the messages on screen are an older copy being fetched again (a partial chat can't be sent into).
          canResubmit={!loading && !activeNeedsLoad && activeQueue.length === 0 && activeChat?.kind !== "run"}
          onResubmit={(index, text, edited) => resubmitFrom(index, text, mainTarget, edited)}
          pendingPrompt={visiblePrompt ?? undefined}
          onPromptAnswer={(answer) => answerPrompt(answer)}
        />
        )}
        </BoardPinContext.Provider>
        </TaskSourceContext.Provider>
        </ArtifactsPanelContext.Provider>
        {/* Find in chat: floats over the top right of the messages, taking no room (styles/find-bar.css). */}
        {/* Not while the messages load: it would say "No results" for a find opened from a search hit. */}
        {!(activeNeedsLoad && displayMessages.length === 0) && chatFind.bar}
        </div>
        {voiceOn && (
          // Voice mode draws nothing of its own: it listens and speaks, and tells the composer below what to show.
          // What's said goes through the same sendMessage and answer paths as typing.
          <React.Suspense fallback={null}>
            <VoiceMode
              onState={setVoiceState}
              messages={displayMessages}
              prompt={visiblePrompt}
              loading={loading}
              onSend={(text) => void sendMessage(text)}
              onAnswer={(answer) => answerPrompt(answer)}
              onContinue={() => void sendMessage("continue", undefined, undefined, "continue")}
              onStopRun={stopActiveRun}
              onEnd={endVoice}
              observerRef={voiceObserverRef}
            />
          </React.Suspense>
        )}
        <MessageInput
          slash={mainSlash}
          chatId={activeChatId}
          toolbarStatus={
            activeChatId && chatGoals[activeChatId] ? (
              <GoalPill
                goal={chatGoals[activeChatId]!}
                onClear={() => void sendMessage("/goal clear")}
                onDismiss={() => setChatGoal(activeChatId, null)}
              />
            ) : undefined
          }
          // While the chat's messages load it can be typed into, but not sent into (sendMessage refuses a partial chat,
          // whose run would start from an empty history): Send waits, disabled, and the draft is kept. Not queued: the
          // queue drains when a run ends, and a message sent the moment it loads would go before the user had read it.
          sendBlocked={activeNeedsLoad ? "Loading this chat…" : undefined}
          onVoiceMode={activeNeedsLoad || activePanel === "board" ? undefined : startVoice}
          voice={voiceOn ? { state: voiceState, onEnd: endVoice } : undefined}
          input={input}
          loading={loading}
          // The server working in this chat by itself (a task's run) can be stopped from here like a run of this tab's.
          isViewingInflight={isViewingInflight || serverWorkingHere}
          placeholder={serverWorkingHere && !activeRun?.running ? "Working on the task. Stop it to step in…" : undefined}
          queued={activeQueue.map(queuedPreview)}
          onEditQueued={(i) => {
            const item = activeQueue[i];
            if (!item) return;
            takeBackQueued(item, draftKey);
            focusComposerAtEnd();
          }}
          onRemoveQueued={(i) => {
            const item = activeQueue[i];
            if (item) updateQueue((q) => q.filter((m) => m !== item));
          }}
          onStop={stopActiveRun}
          currentModel={selectedModel}
          onModelChange={changeModel}
          activeAgentId={activeChat?.agentId}
          onSelectAgent={(agent) => {
            if (agent) openAgentChat(agent);
            else startNewChat();
          }}
          onInput={setInput}
          onSend={() => sendFromComposer()}
          promptPending={composerPrompt}
          attachments={draftFiles}
          onAddFiles={(files) => addFiles(draftKey, files)}
          onRemoveAttachment={(key) => removeFile(draftKey, key)}
          references={draftRefs}
          onAddReference={(ref) => addRef(draftKey, ref)}
          onRemoveReference={(key) => removeRef(draftKey, key)}
        />
          </>
        )}
          </BoardDock>
        )}
      </div>
      {searchOpen && (
        <ChatSearchModal
          chats={chats}
          runningChatIds={sidebarRunningIds}
          chatsLoading={!chatsHydrated}
          agentName={(id) => agentById.get(id)?.name}
          onClose={() => setSearchOpen(false)}
          onOpenAgent={openAgentChat}
          onOpenNote={(path, line, find) => {
            // The token makes opening the same hit twice go to its line again. With `find`, the note opens with its
            // find bar on the query, at the match on that line.
            setNoteFocus(line === undefined ? null : { line, token: Date.now(), find });
            openPage(notePagePath(path));
          }}
          onNewChat={(draft) => {
            startNewChat();
            setActivePanel("chat");
            // What was typed in search becomes the new chat's draft, ready to send or edit.
            if (draft) setDraft(NEW_CHAT_DRAFT, draft);
          }}
          compose={{
            // Tab: the dialog becomes this composer (the chat's own, compact, like Quick chat's), with what was typed
            // as its draft under a key of its own; Enter starts a new chat with it (sendFromSearch).
            draft: drafts[SEARCH_COMPOSE_DRAFT] ?? "",
            setDraft: (text) => setDraft(SEARCH_COMPOSE_DRAFT, text),
            render: () => (
              // The docked composer's own variant, so the floating input has the chat's sizes (shell.css drops its rule).
              <MessageInput
                slash={searchComposeSlash}
                // The model a new chat would start on; a pick is remembered for new chats as /new's picker does, and
                // leaves the open chat's model alone.
                currentModel={searchModel ?? readLastModel()}
                onModelChange={(model) => {
                  setSearchModel(model);
                  rememberLastModel(model);
                }}
                onSelectAgent={(agent) => {
                  // As on /new: an agent opens its own chat, here taking what was typed as its draft.
                  if (!agent) return;
                  const text = drafts[SEARCH_COMPOSE_DRAFT] ?? "";
                  const target = chatsRef.current.find((c) => c.agentId === agent.id)?.id ?? `chat_${agent.id}`;
                  if (text.trim() && !(drafts[target] ?? "").trim()) {
                    setDraft(target, text);
                    setDraft(SEARCH_COMPOSE_DRAFT, "");
                  }
                  openAgentChat(agent);
                  setActivePanel("chat");
                  setSearchOpen(false);
                  focusComposerAtEnd();
                }}
                input={drafts[SEARCH_COMPOSE_DRAFT] ?? ""}
                loading={false}
                isViewingInflight={false}
                onStop={() => undefined}
                onInput={(text) => setDraft(SEARCH_COMPOSE_DRAFT, text)}
                onSend={sendFromSearch}
                attachments={fileDrafts[SEARCH_COMPOSE_DRAFT] ?? []}
                onAddFiles={(files) => addFiles(SEARCH_COMPOSE_DRAFT, files)}
                onRemoveAttachment={(key) => removeFile(SEARCH_COMPOSE_DRAFT, key)}
                references={refDrafts[SEARCH_COMPOSE_DRAFT] ?? []}
                onAddReference={(ref) => addRef(SEARCH_COMPOSE_DRAFT, ref)}
                onRemoveReference={(key) => removeRef(SEARCH_COMPOSE_DRAFT, key)}
                placeholder="Message a new chat…"
              />
            ),
          }}
          onOpen={(chatId, messageIndex, find) => {
            const chat = chatsRef.current.find((c) => c.id === chatId);
            if (!chat) return;
            switchToChat(chat);
            if (messageIndex !== undefined && find) {
              // A message hit opens the chat's find bar on the query, at that message's match (ChatFind falls back to
              // showing the message when it holds no literal match).
              setFocusMessage(null);
              chatFind.open({ chatId, query: find, at: messageIndex });
              return;
            }
            // The token makes opening the same result twice scroll to it again.
            setFocusMessage(messageIndex === undefined ? null : { chatId, index: messageIndex, token: Date.now() });
          }}
        />
      )}
      {artifactsPanel && showsChat && !KindView && artifactsPanel.sessionId === displaySessionId && (
        <ArtifactsPanel
          key={artifactsPanel.sessionId ?? "no-session"}
          sessionId={artifactsPanel.sessionId}
          data={chatArtifacts}
          view={artifactsPanel.view}
          onViewChange={(view) => {
            if (view.kind === "list") setArtifactsPanel({ sessionId: artifactsPanel.sessionId, view });
            else openArtifact(view);
          }}
          onMaximize={(item) => {
            if (artifactsPanel.sessionId) setArtifactViewer({ sessionId: artifactsPanel.sessionId, item });
          }}
          onClose={dismissArtifacts}
          pinned={artifactsPinned}
          onTogglePin={canPinArtifacts && !isMobile ? toggleArtifactsPin : undefined}
          motion={dockMotion === "unpin" ? null : dockMotion}
          onMotionEnd={endDockMotion}
        />
      )}
      {dockMotion === "unpin" && (
        // Just unpinned: the column's room going back to the chat while the card floats where it was.
        <div className="artifacts-dock-spacer" aria-hidden="true" onAnimationEnd={() => endDockMotion("unpin")} />
      )}
      {artifactViewer && showsChat && !KindView && artifactViewer.sessionId === displaySessionId && (
        <ArtifactViewer
          sessionId={artifactViewer.sessionId}
          data={chatArtifacts}
          item={artifactViewer.item}
          onItemChange={(item) => setArtifactViewer({ sessionId: artifactViewer.sessionId, item })}
          onClose={() => setArtifactViewer(null)}
        />
      )}
      <FolderSuggestionToast
        suggestionKey={chatFolders.suggestion?.chatId ?? null}
        chatTitle={chats.find((c) => c.id === chatFolders.suggestion?.chatId)?.title ?? ""}
        folderName={chatFolders.folders.find((f) => f.id === chatFolders.suggestion?.folderId)?.name ?? ""}
        onMove={() => chatFolders.suggestion && chatFolders.resolveSuggestion(chatFolders.suggestion, true)}
        onDismiss={() => chatFolders.suggestion && chatFolders.resolveSuggestion(chatFolders.suggestion, false)}
      />
      <NotificationNudge />
      {/* Tasks' reminders and notices, in every page: this is also what follows the server's task events. */}
      <TaskToasts />
      <BoardPickHost />
      {companion !== "off" && (
        <React.Suspense fallback={null}>
          <Companion kind={companion} />
        </React.Suspense>
      )}
      {/* The quick chat: the same message list, composer and sendMessage as the chat above, in a floating card.
          After .main, so `.chat-input` lookups for the main composer still find that one first. */}
      {quickOpen && (
        <QuickChat
          replyModel={[...quickTarget.messages].reverse().find((m) => m.role === "assistant" && m.meta?.model)?.meta?.model}
          canNew={quickTarget.messages.length > 0 || Boolean(quickRun)}
          canSave={Boolean(quickTarget.sessionId) && !quickTarget.loading && quickTarget.messages.length > 0}
          onNew={() => {
            clearQuickChat();
            focusQuickChatComposer();
          }}
          onSave={saveQuickChat}
          onClose={() => setQuickOpen(false)}
        >
          <div className="quick-chat-body">
            {quickTarget.messages.length === 0 ? (
              <div className="quick-chat-empty">
                <p>Ask something quick. It isn't kept unless you save it as a chat.</p>
              </div>
            ) : (
              <MessageList
                key={quickEpoch}
                messages={quickTarget.messages}
                chatId={QUICK_CHAT_ID}
                sessionId={quickTarget.sessionId ?? ""}
                loading={quickTarget.loading}
                isViewingInflight={Boolean(quickRun)}
                onNewChat={startNewChat}
                onOpenArtifact={downloadQuickArtifact}
                onContinue={() => void sendMessage("continue", undefined, undefined, "continue", undefined, undefined, quickTarget)}
                canResubmit={!quickTarget.loading && quickQueue.length === 0}
                onResubmit={(index, text, edited) => resubmitFrom(index, text, quickTarget, edited)}
                pendingPrompt={quickTarget.prompt ?? undefined}
                onPromptAnswer={(answer) => answerPrompt(answer, quickTarget)}
              />
            )}
          </div>
          <MessageInput
            variant="compact"
            hideModelPicker
            // No /goal (a throwaway question has nowhere to show one) and nothing that would leave the card.
            slash={quickSlash}
            input={drafts[QUICK_CHAT_ID] ?? ""}
            loading={quickTarget.loading}
            isViewingInflight={Boolean(quickRun)}
            queued={quickQueue.map(queuedPreview)}
            onEditQueued={(i) => {
              const item = quickQueue[i];
              if (!item) return;
              takeBackQueued(item, QUICK_CHAT_ID);
              focusQuickChatComposer();
            }}
            onRemoveQueued={(i) => {
              const item = quickQueue[i];
              if (item) updateQueue((q) => q.filter((m) => m !== item));
            }}
            onStop={() => runsRef.current.get(QUICK_CHAT_ID)?.controller.abort()}
            onInput={(text) => setDraft(QUICK_CHAT_ID, text)}
            onSend={() => sendFromComposer(quickTarget)}
            promptPending={promptPendingFor(quickTarget)}
            attachments={fileDrafts[QUICK_CHAT_ID] ?? []}
            onAddFiles={(files) => addFiles(QUICK_CHAT_ID, files)}
            onRemoveAttachment={(key) => removeFile(QUICK_CHAT_ID, key)}
            references={refDrafts[QUICK_CHAT_ID] ?? []}
            onAddReference={(ref) => addRef(QUICK_CHAT_ID, ref)}
            onRemoveReference={(key) => removeRef(QUICK_CHAT_ID, key)}
            placeholder={quickTarget.loading || quickTarget.prompt ? undefined : "Ask a quick question…"}
          />
        </QuickChat>
      )}
    </div>
    </SidebarControlContext.Provider>
  );
}
