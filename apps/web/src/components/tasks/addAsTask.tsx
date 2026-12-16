import React, { createContext, useContext, useState } from "react";
import { ListPlus } from "lucide-react";
import type { TaskLink } from "@rye/shared";
import { plainText } from "../../utils/notifications";
import { openAppPath, taskPath } from "../../utils/routes";
import { createTask } from "../../utils/tasksApi";
import { dismissTaskToast, showTaskToast } from "./TaskToasts";

/*
 * "Add as task" from a chat (docs/design/tasks.md §2.4): a reply, or the part of one that is selected, becomes a
 * task that links back to the chat it came from. The chat says which chat it is through `TaskSourceContext`
 * (App.tsx, around the main chat's messages); without it nothing is offered, which is how Quick chat (it isn't a
 * stored chat, so there is nothing to link to) and code chats stay as they were.
 *
 * The task's title is the text's first line; when there is more, all of it goes in the notes. Having notes and a
 * link makes it work, so it shows on the Board as well as in the List.
 */

export interface TaskSource {
  chatId: string;
  /** The chat's title, for the link. */
  title?: string;
}

export const TaskSourceContext = createContext<TaskSource | null>(null);

const TITLE_MAX = 100;

/** A one-line title from the start of some Markdown, cut at a word. */
export function taskTitleFrom(text: string): string {
  const firstLine = text.split("\n").map((line) => plainText(line)).find((line) => line.length > 0) ?? "";
  if (firstLine.length <= TITLE_MAX) return firstLine.replace(/[:.;,]+$/, "");
  const cut = firstLine.slice(0, TITLE_MAX);
  return `${cut.slice(0, Math.max(40, cut.lastIndexOf(" "))).trimEnd()}…`;
}

/** Makes a task from `text`, linked to the chat, and says so in the corner with a way to open it. */
export async function addAsTask(text: string, source: TaskSource): Promise<void> {
  const body = text.trim();
  const title = taskTitleFrom(body);
  if (!title) return;
  const link: TaskLink = { type: "chat", ref: source.chatId, ...(source.title ? { title: source.title.slice(0, 200) } : {}) };
  try {
    // The text is kept whole in the notes unless the title already says all of it.
    const saysItAll = plainText(body).replace(/[:.;,]+$/, "") === title;
    const task = await createTask({ title, links: [link], ...(saysItAll ? {} : { notes: body }) });
    const key = `added-${task.id}`;
    showTaskToast({
      key,
      icon: "plus",
      title: "Added to Tasks",
      detail: task.title,
      actions: [{ label: "Open", primary: true, onClick: () => { dismissTaskToast(key); openAppPath(taskPath(task.id)); } }],
      timeoutMs: 8000,
    });
  } catch (err) {
    showTaskToast({ key: "add-failed", icon: "plus", title: "Couldn't add the task", detail: err instanceof Error ? err.message : undefined, actions: [], timeoutMs: 6000 });
  }
}

/** The reply's own button, beside Copy: the whole reply as a task. Draws nothing outside a chat that offers it. */
export function AddAsTaskButton({ text, className = "icon-btn copy message-action" }: { text: () => string; className?: string }) {
  const source = useContext(TaskSourceContext);
  const [busy, setBusy] = useState(false);
  if (!source) return null;
  return (
    <button
      type="button"
      className={className}
      aria-label="Add as task"
      title="Add as task"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void addAsTask(text(), source).finally(() => setBusy(false));
      }}
    >
      <ListPlus size={14} />
    </button>
  );
}
