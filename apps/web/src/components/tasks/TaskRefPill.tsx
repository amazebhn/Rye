import React from "react";
import { findTaskRefs, formatTaskRef, isClosed, TASK_STATUS_LABELS } from "@rye/shared";
import { openAppPath, taskPath } from "../../utils/routes";
import { useTasksWhen } from "../../utils/tasksApi";

/*
 * "T-12" in a reply (docs/design/tasks.md §2.6): a task's number, as the agent's tools give it and as the user
 * types it, drawn as a small pill that opens the task.
 *
 * - **Only numbers that exist.** The number is looked up in the tab's own task list (open tasks and the last 30
 *   days' done ones); anything else ("T-800", a task deleted since) stays the plain text it was. The list is
 *   asked for once, by the first reply that writes such a number, so a chat that never names a task fetches
 *   nothing; after that the server's events keep it current, and a pill appears or goes as tasks do.
 * - **Never in code or links.** The remark plugin rewrites text nodes only: inline code and code blocks hold
 *   their text as a value, not as text nodes, and links are skipped.
 */

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string>; hChildren?: MarkdownNode[] };
}

/** The attribute a marked reference carries: its number. */
export const TASK_REF_ATTR = "data-task-ref";

/**
 * Marks each "T-12" in reply text (a capital T, a hyphen, the number, standing alone: `findTaskRefs`) so it can
 * be drawn as a pill. Whether the number is a real task is decided when drawing (`TaskRefPill`).
 */
export function remarkTaskRefs() {
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (parent.type === "link" || parent.type === "linkReference") return;
      const children = parent.children;
      if (!children) return;
      const next: MarkdownNode[] = [];
      for (const node of children) {
        if (node.type !== "text" || !node.value?.includes("T-")) {
          visit(node);
          next.push(node);
          continue;
        }
        const text = node.value;
        let last = 0;
        for (const ref of findTaskRefs(text)) {
          if (ref.start > last) next.push({ type: "text", value: text.slice(last, ref.start) });
          const raw = text.slice(ref.start, ref.end);
          next.push({
            type: "taskRef",
            value: raw,
            data: { hName: "span", hProperties: { [TASK_REF_ATTR]: String(ref.number) }, hChildren: [{ type: "text", value: raw }] },
          });
          last = ref.end;
        }
        if (last === 0) next.push(node);
        else if (last < text.length) next.push({ type: "text", value: text.slice(last) });
      }
      parent.children = next;
    };
    visit(tree);
  };
}

/** A "T-12" in a reply: a pill that opens the task when one has that number, the plain text otherwise. */
export function TaskRefPill({ number, children }: { number: number; children: React.ReactNode }) {
  const { tasks } = useTasksWhen(true);
  const task = tasks.find((t) => t.number === number);
  if (!task) return <>{children}</>;
  const ref = formatTaskRef(task);
  const about = `${ref} ${task.title} · ${TASK_STATUS_LABELS[task.status]}`;
  return (
    <button
      type="button"
      className={`task-ref-pill${isClosed(task) ? " is-done" : ""}`}
      onClick={() => openAppPath(taskPath(task.id))}
      title={`${about}. Open it in Tasks.`}
      aria-label={`${about}. Open it in Tasks.`}
    >
      {ref}
    </button>
  );
}
