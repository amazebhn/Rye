import React, { useEffect, useState } from "react";
import CodeMenu from "../code/CodeMenu";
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

type ChatActionsProps = {
  sessionId: string | undefined;
  onHandoff?: () => void;
  onFind?: () => void;
  pii?: ChatHeaderPii;
  /** More rows after the chat's own (a board's: Rename board, Copy as Markdown, Delete board…). */
  menuItems?: (close: () => void) => React.ReactNode;
};

/** The chat's ⋯: the app's menu (CodeMenu, portalled to `body`, so nothing in the header can trap or clip it). */
function ChatActionsMenu(props: ChatActionsProps) {
  return (
    <CodeMenu
      label="More chat actions"
      title="More actions"
      rootClassName="chat-header-menu"
      triggerClassName="chat-header-db-btn"
      menuClassName="chat-header-dropdown"
      trigger={<MoreVertical size={16} />}
    >
      {(close) => <ChatActionsItems {...props} close={close} />}
    </CodeMenu>
  );
}

/** "Find in chat" as a row of the chat's ⋯: opens the chat's find bar, its key shown. */
export function FindMenuRow({ onFind, close, iconSize = 17 }: { onFind: () => void; close: () => void; iconSize?: number }) {
  return (
    <button
      type="button"
      className="sidebar-dropdown-item"
      role="menuitem"
      onClick={() => {
        close();
        onFind();
      }}
    >
      <Search size={iconSize} />
      <span>Find in chat</span>
      <kbd className="chat-header-dropdown-key">{IS_MAC ? "⌘F" : "Ctrl+F"}</kbd>
    </button>
  );
}

/**
 * The chat's PII mode switch as a row of the chat's ⋯. The menu stays open so the switch
 * is seen to move; a refusal shows under it. Mounted with its menu, so an error starts fresh each time it opens.
 */
export function PiiMenuRow({ pii, iconSize = 17 }: { pii: ChatHeaderPii; iconSize?: number }) {
  const [piiError, setPiiError] = useState<string | null>(null);
  const togglePii = () => {
    setPiiError(null);
    pii.onChange(!pii.enabled).catch((err: unknown) => setPiiError(err instanceof Error ? err.message : "PII mode couldn't be changed."));
  };
  return (
    <>
      <button
        type="button"
        className="sidebar-dropdown-item"
        role="menuitemcheckbox"
        aria-checked={pii.enabled}
        onClick={togglePii}
        title={PII_SWITCH_TITLE}
      >
        <Shield size={iconSize} />
        <span>PII mode</span>
        <span className={`settings-switch chat-header-pii-switch${pii.enabled ? " is-on" : ""}`} aria-hidden="true" />
      </button>
      {piiError && <p className="chat-header-pii-error" role="alert">{piiError}</p>}
    </>
  );
}

/**
 * The chat's Artifacts button (always there; disabled until the chat has a session).
 */
export function ArtifactsButton({ sessionId, count, open, onToggle }: { sessionId: string | undefined; count: number; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={`chat-header-db-btn chat-header-artifacts-btn${open ? " active" : ""}`}
      onClick={onToggle}
      disabled={!sessionId}
      title={!sessionId ? "Files and results this chat makes show here" : open ? "Hide this chat’s files and results" : count > 0 ? "This chat’s files and results" : "This chat’s files and results (none yet)"}
      aria-label="Artifacts"
      aria-expanded={sessionId ? open : undefined}
      aria-controls={open ? "artifacts-panel" : undefined}
    >
      <Layers size={16} aria-hidden="true" />
    </button>
  );
}

/** Mounted with the menu, so "Copied" and a PII error start fresh each time it opens. */
function ChatActionsItems({ sessionId, onHandoff, onFind, pii, menuItems, close }: ChatActionsProps & { close: () => void }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(close, 1000);
    return () => window.clearTimeout(t);
  }, [copied, close]);

  const copyId = () => {
    if (!sessionId) return;
    void navigator.clipboard.writeText(sessionId).then(() => setCopied(true), close);
  };

  const run = (action: () => void) => () => {
    close();
    action();
  };

  return (
    <>
      {/* The chat's find bar (ChatFind), for a phone, which has no ⌘F; its key is shown for everyone else. */}
      {onFind && <FindMenuRow onFind={onFind} close={close} />}
      {sessionId && (
        <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={copyId} title={sessionId}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          <span>{copied ? "Copied" : "Copy chat ID"}</span>
          <code className="chat-header-dropdown-id">{sessionId.slice(0, 8)}</code>
        </button>
      )}
      {pii && <PiiMenuRow pii={pii} />}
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
      {menuItems?.(close)}
    </>
  );
}

export interface ChatHeaderProps {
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
  /** In place of the title: a field renaming what the header names (a board's Rename board). */
  titleEditor?: React.ReactNode;
  /** Buttons before the environment pill (a board's History). */
  actions?: React.ReactNode;
  /** Rows after the ⋯ menu's own (a board's items); with them the ⋯ is always there. */
  menuItems?: (close: () => void) => React.ReactNode;
  /**
   * The seasonal decoration hanging from the header and its snow (default on). A board's page turns it off (the
   * user: "maybe no holiday decor (aside from hat) on the board"), so neither it nor `--seasonal-drop` is there.
   */
  decorate?: boolean;
}

/**
 * The chat's top bar. A board's page (BoardFrame) uses this same header for the board's chat, titled with the board's
 * name, with its History button (`actions`), its items in the ⋯ menu (`menuItems`) and an in-place rename
 * (`titleEditor`); nothing else differs from `/c/<id>`.
 */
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
  titleEditor,
  actions,
  menuItems,
  decorate = true,
}: ChatHeaderProps) {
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
        {titleEditor ? (
          titleEditor
        ) : activeAgent ? (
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
      {actions}
      {env && <EnvStatus value={env.value} onChange={env.onChange} />}
      {/* Always there (the user's call: a hidden one left a gap). Before the chat has a session (Home, a new chat) there
          is nothing to show yet, so it is disabled, and nothing moves when the first message goes in. */}
      <ArtifactsButton sessionId={displaySessionId} count={artifactCount} open={artifactsOpen} onToggle={onToggleArtifacts} />
      {(displaySessionId || pii || onFind || menuItems) && <ChatActionsMenu sessionId={displaySessionId} onHandoff={onHandoff} onFind={onFind} pii={pii} menuItems={menuItems} />}
      {contextPct !== undefined && (
        <span className="chat-header-session" style={{ color: ctxColor, marginLeft: 4 }} title="Context window usage">
          ctx {contextPct}%
        </span>
      )}
      {/* Today's seasonal decoration under the rule, if any (Settings → Advanced): out of the layout, takes no pointer. */}
      {decorate && <SeasonalDecoration />}
    </header>
  );
}
