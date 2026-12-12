import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, FileOutput, Layers, MoreVertical, Search, Shield } from "lucide-react";
import SidebarButton from "../shell/SidebarButton";
import EnvStatus from "../shell/EnvStatus";
import AgentAvatar from "../agents/AgentAvatar";
import AgentHoverCard from "../agents/AgentHoverCard";
import SeasonalDecoration from "../seasonal/SeasonalDecoration";
import type { AgentRecord } from "../../utils/types";

/**
 * PII mode for the chat on show (docs/design/pii-mode.md §10): its switch in the ⋯ menu and, while on, the
 * "Protected" tag beside the title. Absent where there is no PII mode to offer.
 */
export interface ChatHeaderPii {
  enabled: boolean;
  /** The chat follows its environment's default (it has no switch of its own yet). */
  fromDefault: boolean;
  /** Flips the switch; rejects with the reason when it can't. */
  onChange: (enabled: boolean) => Promise<void>;
}

const PII_SWITCH_TITLE =
  "Hides personal data from hosted models: values are replaced by tokens before anything leaves this machine, and you still see the real ones. Turned on in a chat that has history, that history is sent again once, masked.";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function ChatActionsMenu({ sessionId, onHandoff, onFind, pii }: {
  sessionId: string | undefined;
  onHandoff?: () => void;
  onFind?: () => void;
  pii?: ChatHeaderPii;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [piiError, setPiiError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    setPiiError(null);
    rootRef.current?.querySelector<HTMLButtonElement>("[role^=menuitem]")?.focus();
    const onMouseDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => { setCopied(false); setOpen(false); }, 1000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const copyId = () => {
    if (!sessionId) return;
    void navigator.clipboard.writeText(sessionId).then(() => setCopied(true), () => setOpen(false));
  };

  // The menu stays open so the switch is seen to move; it closes like any menu (Escape, a click elsewhere).
  const togglePii = () => {
    if (!pii) return;
    setPiiError(null);
    pii.onChange(!pii.enabled).catch((err: unknown) => setPiiError(err instanceof Error ? err.message : "PII mode couldn't be changed."));
  };

  const run = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <div className="chat-header-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`chat-header-db-btn${open ? " active" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title="More actions"
        aria-label="More chat actions"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreVertical size={16} />
      </button>
      {open && (
        <div className="sidebar-dropdown chat-header-dropdown" role="menu">
          {/* The chat's find bar (ChatFind), for a phone, which has no ⌘F; its key is shown for everyone else. */}
          {onFind && (
            <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={run(onFind)}>
              <Search size={17} />
              <span>Find in chat</span>
              <kbd className="chat-header-dropdown-key">{IS_MAC ? "⌘F" : "Ctrl+F"}</kbd>
            </button>
          )}
          {sessionId && (
            <button
              type="button"
              className="sidebar-dropdown-item"
              role="menuitem"
              onClick={copyId}
              title={sessionId}
            >
              {copied ? <Check size={17} /> : <Copy size={17} />}
              <span>{copied ? "Copied" : "Copy chat ID"}</span>
              <code className="chat-header-dropdown-id">{sessionId.slice(0, 8)}</code>
            </button>
          )}
          {pii && (
            <button
              type="button"
              className="sidebar-dropdown-item"
              role="menuitemcheckbox"
              aria-checked={pii.enabled}
              onClick={togglePii}
              title={PII_SWITCH_TITLE}
            >
              <Shield size={17} />
              <span>PII mode</span>
              <span className={`settings-switch chat-header-pii-switch${pii.enabled ? " is-on" : ""}`} aria-hidden="true" />
            </button>
          )}
          {pii && piiError && <p className="chat-header-pii-error" role="alert">{piiError}</p>}
          {onHandoff && (
            <button
              type="button"
              className="sidebar-dropdown-item"
              role="menuitem"
              onClick={run(onHandoff)}
              title="Write a handoff doc another engineer's agent can pick up"
            >
              <FileOutput size={17} />
              <span>Export handoff doc</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface Props {
  chatTitle: string | undefined;
  activeAgent?: AgentRecord;
  displaySessionId: string | undefined;
  contextPct: number | undefined;
  /** The chat's files and stored results; the Artifacts button shows only when there are some. */
  artifactCount: number;
  artifactsOpen: boolean;
  onToggleArtifacts: () => void;
  onHandoff?: () => void; // absent until the chat has a session
  /** Opens the chat's find bar; absent when there is nothing to search (no messages, a chat of another kind). */
  onFind?: () => void;
  /** Something small beside the title: the task a background run's chat belongs to. */
  titleExtra?: React.ReactNode;
  /** PII mode for this chat; absent when the server has none. A chat with no session yet (a new chat) has it too. */
  pii?: ChatHeaderPii;
  /** The chat's environment and how to change it, with its connections' status ring (`EnvStatus`). */
  env?: { value: string | undefined; onChange: (key: string) => void };
}

export default function ChatHeader({
  chatTitle,
  titleExtra,
  activeAgent,
  displaySessionId,
  contextPct,
  artifactCount,
  artifactsOpen,
  onToggleArtifacts,
  onHandoff,
  onFind,
  pii,
  env,
}: Props) {
  const ctxColor =
    contextPct === undefined ? undefined
    : contextPct >= 85 ? "#dc2626"
    : contextPct >= 60 ? "#d97706"
    : "var(--main-fg-faint)";

  return (
    <header className="chat-header">
      <SidebarButton />
      <span className={`chat-header-title${titleExtra ? " chat-header-title--extra" : ""}`} style={activeAgent ? { display: "inline-flex", alignItems: "center", gap: 8 } : undefined}>
        {/* Keyed by what it says, so a new title eases in (chat-header-in) instead of snapping. */}
        {activeAgent ? (
          <AgentHoverCard agent={activeAgent} placement="bottom">
            <span key={activeAgent.id} className="chat-header-title-text" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <AgentAvatar agent={activeAgent} size="sm" hideTooltip />
              <span>{activeAgent.name}</span>
            </span>
          </AgentHoverCard>
        ) : (
          <span key={chatTitle ?? ""} className="chat-header-title-text" style={{ display: "inline-block" }}>{chatTitle ?? "Rye Agent"}</span>
        )}
        {titleExtra}
      </span>
      <span className="chat-header-spacer" />
      {/* The environment as a pill at the right, before the actions (its connections' ring and its name). PII mode
          shows nothing here: it is on by default, and its switch is in the ⋯ menu. */}
      {env && <EnvStatus value={env.value} onChange={env.onChange} />}
      {/* Always there (the user's call: a hidden one left a gap). Before the chat has a session (Home, a new chat) there
          is nothing to show yet, so it is disabled, and nothing moves when the first message goes in. */}
      <button
        type="button"
        className={`chat-header-db-btn chat-header-artifacts-btn${artifactsOpen ? " active" : ""}`}
        onClick={onToggleArtifacts}
        disabled={!displaySessionId}
        title={!displaySessionId ? "Files and results this chat makes show here" : artifactsOpen ? "Hide this chat’s files and results" : artifactCount > 0 ? "This chat’s files and results" : "This chat’s files and results (none yet)"}
        aria-label="Artifacts"
        aria-expanded={displaySessionId ? artifactsOpen : undefined}
        aria-controls={artifactsOpen ? "artifacts-panel" : undefined}
      >
        <Layers size={16} aria-hidden="true" />
      </button>
      {(displaySessionId || pii || onFind) && <ChatActionsMenu sessionId={displaySessionId} onHandoff={onHandoff} onFind={onFind} pii={pii} />}
      {contextPct !== undefined && (
        <span className="chat-header-session" style={{ color: ctxColor, marginLeft: 4 }} title="Context window usage">
          ctx {contextPct}%
        </span>
      )}
      {/* Today's seasonal decoration under the rule, if any (Settings → Advanced): out of the layout, takes no pointer. */}
      <SeasonalDecoration />
    </header>
  );
}
