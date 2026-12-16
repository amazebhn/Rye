/**
 * "Pin to board" (docs/design/board.md §7): only the user pins, from a chat that isn't a board's own. A stored result is
 * copied by the server (never expiring, its SQL kept); a reply's table, chart or selected text is sent as the card.
 * Offered where `BoardPinContext` is provided (App, round the main chat's messages when that chat isn't on a board).
 */

import { createContext, useContext, useEffect, useState } from "react";
import Modal from "../shared/Modal";
import { LayoutDashboard, Pin, Plus } from "lucide-react";
import type { BoardCard } from "@rye/shared";
import CodeMenu from "../code/CodeMenu";
import { createBoard, pinToBoard, reloadBoards, useBoards } from "../../utils/boardsApi";
import { boardPath, openAppPath } from "../../utils/routes";
import { showBoardToast } from "./boardToast";
import "../../styles/board.css";

export interface BoardPinSource {
  chatId: string;
  chatTitle?: string;
}

export const BoardPinContext = createContext<BoardPinSource | null>(null);
export const useBoardPin = () => useContext(BoardPinContext);

export type PinWhat =
  | { resultId: string; sessionId: string }
  | { card: { kind: BoardCard["kind"]; title: string; body?: string; data?: BoardCard["data"] } };

const failed = (err: unknown) => showBoardToast("Couldn't pin it", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined });

/** Pins to `boardId`, or to a new board named `title` when `boardId` is null. */
export async function pinTo(boardId: string | null, what: PinWhat, source: BoardPinSource, title: string): Promise<void> {
  try {
    const board = boardId ? { id: boardId, title } : await createBoard(title.slice(0, 80) || "Untitled board");
    await pinToBoard(board.id, "card" in what ? { ...what, chatId: source.chatId, chatTitle: source.chatTitle } : { ...what, chatId: source.chatId });
    void reloadBoards().catch(() => {});
    showBoardToast(`Pinned to ${board.title}`, { label: "Open", run: () => openAppPath(boardPath(board.id)) }, { key: "board-pinned" });
  } catch (err) {
    failed(err);
  }
}

/**
 * The pin icon and its menu: the latest boards, then "New board". `build` is called when a board is picked, so a
 * table's rows are read as they are then (and a chart's stored rows fetched). `name` is a new board's title.
 */
export default function PinToBoardMenu({ build, name, className = "table-frame-action", size = 15, label = "Pin to board" }: {
  build: () => PinWhat | Promise<PinWhat> | null;
  name: string;
  className?: string;
  size?: number;
  label?: string;
}) {
  const source = useBoardPin();
  const [open, setOpen] = useState(false);
  if (!source) return null;
  return (
    <CodeMenu
      label={label}
      title={label}
      trigger={<Pin size={size} aria-hidden="true" />}
      triggerClassName={className}
      menuClassName="board-pin-menu"
      align="right"
      onOpenChange={setOpen}
    >
      {(close) => (open ? <PinItems close={close} build={build} name={name} source={source} /> : null)}
    </CodeMenu>
  );
}

function PinItems({ close, build, name, source }: { close: () => void; build: () => PinWhat | Promise<PinWhat> | null; name: string; source: BoardPinSource }) {
  const { boards } = useBoards();
  const pick = (boardId: string | null, title: string) => {
    close();
    void Promise.resolve()
      .then(build)
      .then((what) => (what ? pinTo(boardId, what, source, title) : undefined))
      .catch(failed);
  };
  return (
    <>
      <div className="board-pin-head">Pin to board</div>
      {boards === null && <div className="board-pin-empty">Loading…</div>}
      {boards?.slice(0, 8).map((b) => (
        <button key={b.id} type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => pick(b.id, b.title)}>
          <LayoutDashboard size={15} aria-hidden="true" />
          <span>{b.title}</span>
        </button>
      ))}
      <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => pick(null, name)}>
        <Plus size={15} aria-hidden="true" />
        <span>New board</span>
      </button>
    </>
  );
}

/** A reply's ```chart spec, made to stand alone on a board: a spec reading a stored result gets that result's rows inline. */
export async function standaloneChart(source: string, sessionId: string): Promise<string> {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(source) as Record<string, unknown>;
  } catch {
    return source;
  }
  if (typeof raw.result_id !== "string") return source;
  const res = await fetch(`/result/${raw.result_id}?session_id=${encodeURIComponent(sessionId)}`);
  if (!res.ok) throw new Error(res.status === 404 ? "That chart's result has expired." : `HTTP ${res.status}`);
  const { rows } = (await res.json()) as { rows?: Array<Record<string, unknown>> };
  const { result_id: _drop, ...rest } = raw;
  return JSON.stringify({ ...rest, data: (rows ?? []).slice(0, 500) });
}

const PICK_EVENT = "rye:pick-board";
interface PickDetail {
  what: PinWhat;
  source: BoardPinSource;
  name: string;
}

/** Asks which board in a small dialog (the selection bar's "Add to board", which has no menu of its own). */
export function pickBoardFor(what: PinWhat, source: BoardPinSource, name: string): void {
  window.dispatchEvent(new CustomEvent<PickDetail>(PICK_EVENT, { detail: { what, source, name } }));
}

/** Mounted once (App): the dialog `pickBoardFor` opens, the same choices as the pin menu. */
export function BoardPickHost() {
  const [pending, setPending] = useState<PickDetail | null>(null);
  useEffect(() => {
    const onPick = (e: Event) => setPending((e as CustomEvent<PickDetail>).detail);
    window.addEventListener(PICK_EVENT, onPick);
    return () => window.removeEventListener(PICK_EVENT, onPick);
  }, []);
  if (!pending) return null;
  return (
    <Modal title="Add to board" onClose={() => setPending(null)} className="modal--compact">
      <div className="board-pick" role="menu" aria-label="Boards">
        <PinItems close={() => setPending(null)} build={() => pending.what} name={pending.name} source={pending.source} />
      </div>
    </Modal>
  );
}

/** A selection in a reply, as a sticky note of its text ("Add to board" in the selection bar). */
export function selectionCard(text: string): PinWhat {
  return { card: { kind: "note", title: "", body: text.trim() } };
}
