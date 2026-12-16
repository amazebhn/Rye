import React, { useLayoutEffect, useRef } from "react";
import type { ChatRecord } from "../../utils/types";
import { kindOf } from "../../chat/kinds";
import { useCodeSessionList } from "../../utils/codeApi";
import { ACTIVITY_LABEL } from "../code/codeFormat";

// Every spinner shares the document timeline's origin as its start time, so all of them rotate in phase.
// Re-applied on every render: reordering the chat list re-inserts the node, which restarts its CSS animation.
export function WorkingSpinner({ label = "Working" }: { label?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current?.getAnimations().forEach((animation) => {
      if (animation.startTime !== 0) animation.startTime = 0;
    });
  });
  return (
    <span
      ref={ref}
      className="sidebar-working"
      role="img"
      aria-label={label}
      title={label === "Working" ? undefined : label}
      onAnimationStart={(e) => e.currentTarget.getAnimations().forEach((animation) => { animation.startTime = 0; })}
    />
  );
}

/** Code sessions' live state by chat id, for the marks of code chats. */
export function useCodeActivityByChat(): Map<string, string> {
  const sessions = useCodeSessionList();
  return new Map(sessions.map((s) => [s.chatId, s.activity]));
}

/**
 * A chat's state at the end of its row, the same wherever a chat is listed (the sidebar, ⌘K): a spinner while it works
 * (here or in another tab, or on the server), the waiting ring while it asks the user something, and otherwise a code
 * session's failed or ready dot or the unread dot. Nothing for a chat with nothing to say.
 */
export function ChatStatusMarks({
  chat,
  running,
  codeActivity,
  isActive = false,
  className = "sidebar-item-indicators",
}: {
  chat: Pick<ChatRecord, "id" | "unread" | "pendingPrompt" | "kind">;
  running: ReadonlySet<string>;
  codeActivity: ReadonlyMap<string, string>;
  /** The chat on screen: its code session's "ready" needs no mark there. */
  isActive?: boolean;
  className?: string;
}) {
  const activity = kindOf(chat) === "code" ? codeActivity.get(chat.id) : undefined;
  const isRunning = running.has(chat.id) || activity === "running";
  // The agent asked a question or needs an approval and is waiting on the user.
  const isWaiting = (Boolean(chat.pendingPrompt) && !isRunning) || activity === "needs_approval";
  const isReady = activity === "ready" && !isActive;
  const isFailed = activity === "error";
  if (!(isRunning || chat.unread || isWaiting || isReady || isFailed)) return null;
  return (
    <span className={className}>
      {isRunning && !isWaiting && <WorkingSpinner label={activity ? ACTIVITY_LABEL.running : "Working"} />}
      {isWaiting ? (
        <span
          className="sidebar-unread sidebar-waiting"
          role="img"
          aria-label={activity === "needs_approval" ? ACTIVITY_LABEL.needs_approval : "Waiting for you"}
          title={activity === "needs_approval" ? ACTIVITY_LABEL.needs_approval : "Waiting for you"}
        />
      ) : isFailed ? (
        <span className="sidebar-unread sidebar-failed" role="img" aria-label={ACTIVITY_LABEL.error} title={ACTIVITY_LABEL.error} />
      ) : isReady && !isRunning ? (
        <span className="sidebar-unread sidebar-ready" role="img" aria-label={ACTIVITY_LABEL.ready} title={ACTIVITY_LABEL.ready} />
      ) : (
        chat.unread && <span className="sidebar-unread" role="img" aria-label="Unread" />
      )}
    </span>
  );
}
