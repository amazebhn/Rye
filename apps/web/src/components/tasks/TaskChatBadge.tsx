import React from "react";
import { ListChecks } from "lucide-react";
import { openAppPath, taskPath } from "../../utils/routes";
import { taskOfRunChat, useTasks } from "../../utils/tasksApi";

/*
 * In the header of a chat that is a task's run (a task given to Rye or an agent is worked on in a chat of its
 * own): "Task: <title>", which opens the task. The run's chat is named after its task, so while the two still
 * read the same the pill says just "Task" rather than the title twice.
 *
 * The task is found in the tab's own list by the link the run added to it; a task that has left the list (done
 * for more than 30 days, deleted) shows nothing.
 */
export default function TaskChatBadge({ chatId, chatTitle }: { chatId: string | undefined; chatTitle: string | undefined }) {
  const { tasks } = useTasks();
  const task = taskOfRunChat(tasks, chatId);
  if (!task) return null;
  const same = (chatTitle ?? "").trim() === task.title.trim();
  return (
    <button
      type="button"
      className="chat-header-task"
      onClick={() => openAppPath(taskPath(task.id))}
      title={`Task: ${task.title}. Open it in Tasks.`}
      aria-label={`Task: ${task.title}. Open it in Tasks.`}
    >
      <ListChecks size={13} aria-hidden="true" />
      <span>{same ? "Task" : `Task: ${task.title}`}</span>
    </button>
  );
}
