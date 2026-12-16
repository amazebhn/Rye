import React from "react";

/**
 * What an opened chat shows in its message area while its messages are fetched (lazy loading, App.tsx): a few
 * message-shaped placeholders laid out with the message list's own classes, so they sit in the same column, with the
 * same names hanging in the margin or above on a phone, as the messages that replace them. The header and the
 * composer stay as they are around it.
 *
 * Where they sit follows how many messages the chat holds (the titles-only list's `messageCount`): a short chat opens
 * at the top, as its messages will; a longer one opens at the bottom, scrolled to its latest messages, so the
 * placeholders sit just above the composer and end with a reply. Placeholders fade in after a moment, so a quick load
 * doesn't flash them. A failed fetch is a quiet line with Retry in the same place.
 */
export default function ChatSkeleton({
  messageCount,
  assistantName = "Rye",
  error,
  onRetry,
}: {
  messageCount?: number;
  assistantName?: string;
  error?: boolean;
  onRetry?: () => void;
}) {
  if (error) {
    return (
      <div className="chat-loading" role="alert">
        <span>Couldn't load this conversation.</span>
        {onRetry && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    );
  }
  const count = messageCount ?? 4;
  // Up to four messages fit any window: drawn from the top. More: the last four, from the bottom.
  const short = count <= 4;
  const shown = Math.max(1, Math.min(count, 4));
  // From the top the chat starts with the user; from the bottom it ends with a reply.
  const firstIsUser = short || shown % 2 === 0;
  const rows = Array.from({ length: shown }, (_, i) => (i % 2 === 0) === firstIsUser);
  return (
    <div className="message-list-shell">
      <div className={`message-list chat-skeleton${short ? "" : " is-bottom"}`} role="status" aria-busy="true" aria-label="Loading this chat">
        <div className="message-list-content chat-skeleton-content" aria-hidden="true">
          {rows.map((user, i) =>
            user ? (
              <div key={i} className="message-row user">
                <span className="message-role user">You</span>
                <div className="message-body user">
                  <div className={`chat-skeleton-bubble${i % 4 < 2 ? "" : " is-long"}`} />
                </div>
              </div>
            ) : (
              <div key={i} className="message-row">
                <span className="message-role assistant">{assistantName}</span>
                <div className="message-body">
                  <div className="chat-skeleton-lines">
                    <span />
                    <span />
                    <span />
                    {i % 4 >= 2 && <span />}
                  </div>
                </div>
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
