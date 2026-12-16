import { dismissTaskToast, showTaskToast } from "../tasks/TaskToasts";

/**
 * A notice in the corner for a board ("Pinned to …", "Deleted … Undo"), drawn by the task notices App already mounts
 * (`TaskToasts`), so there is one place notices appear.
 */
export function showBoardToast(
  title: string,
  action?: { label: string; run: () => void },
  opts: { key?: string; icon?: "plus" | "trash" | "alert"; detail?: string } = {},
): void {
  const key = opts.key ?? `board-${Date.now()}`;
  showTaskToast({
    key,
    icon: opts.icon ?? (action?.label === "Undo" ? "trash" : "plus"),
    title,
    detail: opts.detail,
    actions: action ? [{ label: action.label, primary: true, onClick: () => { dismissTaskToast(key); action.run(); } }] : [],
    timeoutMs: 8000,
  });
}
