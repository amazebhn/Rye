import React, { useCallback, useEffect, useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { groupTasks, isClosed, type Task } from "@rye/shared";
import { openAppPath, PANEL_PATHS, taskPath } from "../../utils/routes";
import { updateTask, useNow, useTasks } from "../../utils/tasksApi";
import { TaskRow } from "./TaskRow";

/*
 * Home's "Today" strip (docs/design/tasks.md §2.4): reminders and tasks that are due today or overdue, under the
 * composer, so the start page answers "what's on". The same rows as the Tasks page: tick one off here, or click
 * it to open it there.
 *
 * **Nothing at all when there is nothing due**, so Home looks exactly as before for someone with no tasks.
 *
 * **It must not push the starter prompts down a moment after the page appears**, which is what a fetch would do.
 * How many rows it last showed is remembered in this browser (`rye.tasks-today`), and that much room is kept from
 * the first frame until the tasks arrive. Only the very first load with tasks moves anything.
 */

const MAX_ROWS = 4;
const HEIGHT_KEY = "rye.tasks-today";

function rememberedRows(): number {
  try {
    const n = Number(window.localStorage.getItem(HEIGHT_KEY));
    return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_ROWS) : 0;
  } catch {
    return 0;
  }
}

function rememberRows(n: number) {
  try {
    if (n > 0) window.localStorage.setItem(HEIGHT_KEY, String(n));
    else window.localStorage.removeItem(HEIGHT_KEY);
  } catch {
    // Private mode: the strip just appears a beat late next time.
  }
}

export default function HomeToday() {
  const { tasks, timeZone, loaded } = useTasks();
  const now = useNow();
  const due = useMemo(() => {
    const groups = groupTasks(tasks.filter((t) => !isClosed(t)), now, timeZone);
    return groups.filter((g) => g.id === "overdue" || g.id === "today").flatMap((g) => g.tasks);
  }, [tasks, now, timeZone]);
  const rows = Math.min(due.length, MAX_ROWS);

  useEffect(() => {
    if (loaded) rememberRows(rows);
  }, [loaded, rows]);

  const toggle = useCallback((task: Task) => {
    void updateTask(task.id, { status: isClosed(task) ? "open" : "done" }).catch(() => {});
  }, []);
  const open = useCallback((task: Task) => openAppPath(taskPath(task.id)), []);

  if (!loaded) {
    const kept = rememberedRows();
    // Room for what was here last time, so the prompts below don't jump when the tasks arrive.
    return kept > 0 ? <div className="home-today is-loading" style={{ "--home-today-rows": kept } as React.CSSProperties} aria-hidden="true" /> : null;
  }
  if (due.length === 0) return null;

  const overdue = groupTasks(due, now, timeZone).find((g) => g.id === "overdue")?.tasks.length ?? 0;
  const more = due.length - rows;
  return (
    <section className="home-today" aria-labelledby="home-today-title" style={{ "--home-today-rows": rows } as React.CSSProperties}>
      <div className="home-today-head">
        <h2 className="home-today-title" id="home-today-title">Today</h2>
        {overdue > 0 && <span className="home-today-overdue">{overdue} overdue</span>}
        <button type="button" className="home-today-all" onClick={() => openAppPath(PANEL_PATHS.tasks)}>
          {more > 0 ? `${more} more` : "All tasks"}
          <ArrowRight size={12} aria-hidden="true" />
        </button>
      </div>
      <div className="tasks-rows">
        {due.slice(0, MAX_ROWS).map((task) => (
          <TaskRow key={task.id} task={task} now={now} timeZone={timeZone} onToggle={toggle} onOpen={open} />
        ))}
      </div>
    </section>
  );
}
