/**
 * The board's chat toggle (2026-12-15; the user: "The ai toggle could stay in the bottom bar"): the last button of the
 * dock, after a separator, like Wren's ✨ "Ask AI" in its bar. BoardCanvas draws it in the dock and BoardFrame in a
 * one-button bar over the Read view; it is in its own file so BoardFrame needn't load the canvas for it.
 */

import { Sparkles } from "lucide-react";

export interface BoardChatToggle {
  open: boolean;
  onToggle: () => void;
}

export function BoardChatButton({ chat }: { chat: BoardChatToggle }) {
  const label = chat.open ? "Hide the chat" : "Show the chat";
  return (
    <button
      type="button"
      className={`board-dock-btn board-dock-chat${chat.open ? " is-on" : ""}`}
      onClick={chat.onToggle}
      title={label}
      aria-label={label}
      aria-expanded={chat.open}
    >
      <Sparkles size={18} aria-hidden="true" />
    </button>
  );
}
