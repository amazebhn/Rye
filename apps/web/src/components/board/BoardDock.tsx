import React from "react";
import { LayoutDashboard } from "lucide-react";
import type { BoardCard } from "@rye/shared";
import BoardFrame, { type BoardChatHeader } from "./BoardFrame";
import { boardPath, openAppPath } from "../../utils/routes";

/**
 * Where App's conversation goes: on a board's page into the board's docked column (BoardFrame), anywhere else as it
 * is. The conversation is always App's own MessageList and MessageInput; nothing here copies them. On a board the top
 * bar is the chat's own ChatHeader (`header`: what App would give it on `/c/<id>`), drawn by BoardFrame across the
 * board and the chat with the board's name, its History button and its ⋯ items.
 */
export default function BoardDock({ board, chatReady, onChat, onSelectCards, agentName, header, children }: {
  board: string | null;
  /** The open chat is the board's: until then the column waits rather than showing another chat. */
  chatReady: boolean;
  onChat: (chatId: string | null, title: string) => void;
  onSelectCards: (boardId: string, cards: BoardCard[]) => void;
  agentName: (id: string) => string | undefined;
  header: BoardChatHeader;
  children: React.ReactNode;
}) {
  if (!board) return <>{children}</>;
  return (
    <BoardFrame
      key={board}
      boardId={board}
      chat={chatReady ? <div className="board-chat-inner">{children}</div> : <div className="board-empty" aria-busy="true" />}
      header={chatReady ? header : { ...header, displaySessionId: undefined, onFind: undefined, onHandoff: undefined, pii: undefined, contextPct: undefined }}
      onChat={onChat}
      onSelectCards={onSelectCards}
      agentName={agentName}
    />
  );
}

/** Beside a board chat's title when it is opened on its own (`/c/<id>`): the board it belongs to, one click away. */
export function BoardChatBadge({ boardId }: { boardId: string }) {
  return (
    <a
      className="chat-header-task board-chat-badge"
      href={boardPath(boardId)}
      onClick={(e) => {
        e.preventDefault();
        openAppPath(boardPath(boardId));
      }}
      title="Open this chat's board"
    >
      <LayoutDashboard size={12} aria-hidden="true" />
      <span>Board</span>
    </a>
  );
}
