import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, CornerDownLeft, Eye, Kanban, List, ListTodo, Plus, Tag, UserRound } from "lucide-react";
import { ASSIGNEE_ME, TASK_GROUP_LABELS, groupTasks, isClosed, parseTaskRef, type Task, type TaskGroupId, type TaskParse } from "@rye/shared";
import { ListPage } from "../shared/ListPageHeader";
import ListFilter from "../shared/ListFilter";
import Collapse from "../shared/Collapse";
import { SheetOptions } from "../shared/MobileListControls";
import { openAppPath, PANEL_PATHS, taskIdFromPath, taskPath } from "../../utils/routes";
import {
  createTask, deleteTask, parseTaskLine, refreshTasks, restoreTask, searchTasksWithComments, updateTask, useNow, useSearchTaskComments, useTasks,
} from "../../utils/tasksApi";
import { TaskCheck, TaskChips, TaskRow } from "./TaskRow";
import TaskSheet from "./TaskSheet";
import TasksBoard from "./TasksBoard";
import { dismissTaskToast, showTaskToast } from "./TaskToasts";

/*
 * The Tasks page (docs/design/tasks.md §2): todos, reminders and work in one place, with two views of it.
 *
 * - **Quick add** at the top: type a line and press Enter. The server reads dates, times, #labels and who it is
 *   for (`@me`, `@rye`, an agent's `@tag`) out of it (tasks/parse.ts, no model), and the row under the field shows
 *   how it reads the line while it is typed: it is the row the line will become, so nothing has to be explained.
 * - **The List** (the default) groups everything by time (Overdue · Today · Tomorrow · This week · Later · No
 *   date), then Done, collapsed (the last 30 days). A row is a checkbox, the title and chips.
 * - **The Board** (`TasksBoard`) shows work only, by status. The choice of view is the page's sections
 *   (`ListPage`'s `tabs`, the app's segmented control) and is remembered in this browser (`rye.tasks-view`).
 *   A task added while on the Board is yours unless the line tags someone, since a bare todo isn't work and
 *   would not show there.
 * - **A task opened** is a sheet at the right (`TaskSheet`), and has an address (/tasks/<id>), which this page
 *   reads itself so that Home, the search dialog and a notification can all open a task with `openAppPath`.
 */

const VIEWS = [
  { value: "list", label: "List", icon: List },
  { value: "board", label: "Board", icon: Kanban },
] as const;
type TasksView = (typeof VIEWS)[number]["value"];
const VIEW_KEY = "rye.tasks-view";

function rememberedView(): TasksView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "board" ? "board" : "list";
  } catch {
    return "list";
  }
}

type Show = "all" | "open" | "done";
const SHOW_OPTIONS: Array<{ value: Show; label: string }> = [
  { value: "all", label: "All tasks" },
  { value: "open", label: "Open" },
  { value: "done", label: "Done" },
];

type Who = "all" | "me" | "agents" | "none";
const WHO_OPTIONS: Array<{ value: Who; label: string }> = [
  { value: "all", label: "Anyone" },
  { value: "me", label: "Mine" },
  { value: "agents", label: "Agents'" },
  { value: "none", label: "Unassigned" },
];
const isWho = (task: Task, who: Who) =>
  who === "all" || (who === "me" ? task.assignee === ASSIGNEE_ME : who === "none" ? task.assignee === null : task.assignee !== null && task.assignee !== ASSIGNEE_ME);

/** The task the address names (/tasks/<id>), and a way to open or close one. */
function useOpenTask(): [number | null, (id: number | null) => void] {
  const [id, setId] = useState(() => taskIdFromPath(window.location.pathname));
  useEffect(() => {
    const onPop = () => setId(taskIdFromPath(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const open = useCallback((next: number | null) => openAppPath(next === null ? PANEL_PATHS.tasks : taskPath(next)), []);
  return [id, open];
}

interface QuickAddProps {
  now: number;
  timeZone: string;
  inputRef: React.RefObject<HTMLInputElement>;
  onAdded: (task: Task) => void;
  /** Who a task is for when its line tags nobody (the Board: you). */
  defaultAssignee: string | null;
}

function QuickAdd({ now, timeZone, inputRef, onAdded, defaultAssignee }: QuickAddProps) {
  const [line, setLine] = useState("");
  const [read, setRead] = useState<{ line: string; parse: TaskParse } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typed = line.trim();

  // How the line reads, as it is typed. The earlier reading stays on screen until the new one arrives.
  useEffect(() => {
    if (!typed) {
      setRead(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      parseTaskLine(typed, controller.signal)
        .then((parse) => setRead({ line: typed, parse }))
        .catch(() => {});
    }, 50);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [typed]);

  const add = async () => {
    if (!typed || busy) return;
    setBusy(true);
    setError(null);
    try {
      // The default only applies when the line names nobody, which the reading of this exact line says.
      const parse = defaultAssignee === null ? null : read && read.line === typed ? read.parse : await parseTaskLine(typed);
      const task = await createTask({ line: typed, ...(parse && parse.assignee === null ? { assignee: defaultAssignee } : {}) });
      setLine("");
      setRead(null);
      onAdded(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add the task.");
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const parse = typed && read ? read.parse : null;
  const understood = parse ? parse.read.length > 0 : false;
  return (
    <div className="tasks-add">
      <label className="tasks-add-field">
        <Plus size={15} className="tasks-add-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="tasks-add-input"
          value={line}
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void add();
            } else if (e.key === "Escape" && line) {
              e.preventDefault();
              e.stopPropagation();
              setLine("");
            }
          }}
          placeholder="Add a task…  call bank tomorrow 3pm #money"
          aria-label="Add a task"
          aria-describedby="tasks-add-preview"
          autoComplete="off"
          maxLength={600}
          enterKeyHint="done"
        />
        <kbd className={`tasks-add-key${typed ? " is-shown" : ""}`} aria-hidden="true"><CornerDownLeft size={11} /></kbd>
      </label>
      {/* Always one row tall, so typing never moves the list: a hint while empty, then the row the line will become. */}
      <div id="tasks-add-preview" className="tasks-add-preview" role="status" aria-live="polite">
        {error ? (
          <span className="tasks-add-hint is-error">{error}</span>
        ) : parse ? (
          <div className="task-row task-row--preview">
            <TaskCheck checked={false} label="Will be added like this" disabled />
            <span className="task-row-main">
              <span className="task-title">{parse.title}</span>
              {parse.past && <span className="skill-badge task-preview-note">That time has passed</span>}
              {!understood && defaultAssignee === null && <span className="task-preview-plain">A todo with no date</span>}
              <TaskChips task={{ ...parse, assignee: parse.assignee ?? defaultAssignee }} now={now} timeZone={timeZone} />
            </span>
          </div>
        ) : (
          <span className="tasks-add-hint">
            {typed ? "Reading…" : defaultAssignee === null ? "Dates, times, #labels, !high and @someone are read as you type. Enter adds it." : "Added here, a task is yours unless you @tag someone. Enter adds it."}
          </span>
        )}
      </div>
    </div>
  );
}

export default function TasksPanel() {
  const { tasks, labels, timeZone, loaded, failed } = useTasks();
  const now = useNow();
  const [view, setView] = useState<TasksView>(rememberedView);
  const [query, setQuery] = useState("");
  const [label, setLabel] = useState("all");
  const [who, setWho] = useState<Who>("all");
  const [show, setShow] = useState<Show>("all");
  const [doneOpen, setDoneOpen] = useState(false);
  const [freshId, setFreshId] = useState<number | null>(null);
  const [openId, openTask] = useOpenTask();
  const addRef = useRef<HTMLInputElement>(null);

  const changeView = useCallback((next: string) => {
    const value: TasksView = next === "board" ? "board" : "list";
    setView(value);
    try {
      window.localStorage.setItem(VIEW_KEY, value);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  }, []);

  // A label that no task carries any more can't stay chosen.
  useEffect(() => {
    if (label !== "all" && loaded && !labels.some((l) => l.label === label)) setLabel("all");
  }, [label, labels, loaded]);

  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  // With "Search task comments" on (Settings → General), the server also finds tasks by their comments; the ids it
  // returns join the ones the page matches itself. Asked 250 ms after typing stops; nothing is asked while it's off.
  const searchComments = useSearchTaskComments();
  const [byComment, setByComment] = useState<ReadonlySet<number>>(() => new Set());
  useEffect(() => {
    const q = query.trim();
    if (!searchComments || !q) {
      setByComment(new Set());
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      searchTasksWithComments(q, ctrl.signal)
        .then(({ commentMatches }) => setByComment(new Set(commentMatches.map((m) => m.taskId))))
        .catch(() => {
          // Aborted, or the server is unreachable: the page's own matches stand.
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, searchComments]);
  // What both views draw from: the search, the label and whose it is. Open / Done is the List's own.
  const matching = useMemo(() => {
    return tasks.filter((task) => {
      if (label !== "all" && !task.labels.includes(label)) return false;
      if (!isWho(task, who)) return false;
      if (words.length === 0) return true;
      const text = `${task.title}\n${task.notes}\n${task.labels.map((l) => `#${l}`).join(" ")}`.toLowerCase();
      // "T-12" finds that task by its number (and not T-120).
      return words.every((w) => parseTaskRef(w) === task.number || text.includes(w)) || byComment.has(task.id);
    });
  }, [tasks, label, who, words, byComment]);
  const shown = useMemo(
    () => (show === "all" ? matching : matching.filter((task) => (show === "done") === isClosed(task))),
    [matching, show],
  );
  const groups = useMemo(() => groupTasks(shown, now, timeZone), [shown, now, timeZone]);

  const openTaskRecord = openId === null ? undefined : tasks.find((t) => t.id === openId);
  // An address naming a task that isn't there (deleted, or never was) is the page itself.
  useEffect(() => {
    if (openId !== null && loaded && !failed && !openTaskRecord) window.history.replaceState(window.history.state, "", PANEL_PATHS.tasks);
  }, [openId, loaded, failed, openTaskRecord]);

  const toggle = useCallback((task: Task) => {
    void updateTask(task.id, { status: isClosed(task) ? "open" : "done" }).catch(() => {});
  }, []);
  const open = useCallback((task: Task) => openTask(task.id), [openTask]);
  const close = useCallback(() => openTask(null), [openTask]);

  const remove = useCallback((task: Task) => {
    openTask(null);
    const key = `deleted-${task.id}`;
    void deleteTask(task.id)
      .then(() => {
        showTaskToast({
          key,
          icon: "trash",
          title: `Deleted “${task.title.length > 48 ? `${task.title.slice(0, 48)}…` : task.title}”`,
          actions: [{ label: "Undo", primary: true, onClick: () => { dismissTaskToast(key); void restoreTask(task.id).catch(() => {}); } }],
          timeoutMs: 8000,
        });
      })
      .catch(() => {});
  }, [openTask]);

  // A task just added shows itself for a moment: it may have landed in a group further down the page.
  const onAdded = useCallback((task: Task) => {
    setFreshId(task.id);
    requestAnimationFrame(() => document.querySelector(`[data-task="${task.id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }, []);
  useEffect(() => {
    if (freshId === null) return;
    const timer = window.setTimeout(() => setFreshId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [freshId]);

  const labelOptions = [{ value: "all", label: "All labels" }, ...labels.map((l) => ({ value: l.label, label: `#${l.label}` }))];
  const board = view === "board";
  const filtering = words.length > 0 || label !== "all" || who !== "all" || (!board && show !== "all");
  const activeFilters = (label !== "all" ? 1 : 0) + (who !== "all" ? 1 : 0) + (!board && show !== "all" ? 1 : 0);
  // Done opens by itself when it is all that is asked for, or when a search may have found something in it.
  const doneExpanded = doneOpen || show === "done" || words.length > 0;

  const renderGroup = (id: TaskGroupId, items: Task[]) => {
    const rows = items.map((task) => (
      <TaskRow
        key={task.id}
        task={task}
        now={now}
        timeZone={timeZone}
        onToggle={toggle}
        onOpen={open}
        active={task.id === openId}
        fresh={task.id === freshId}
        // Under "Tomorrow" a time doesn't need to say the day again.
        impliedDay={id === "tomorrow" ? "Tomorrow" : undefined}
      />
    ));
    if (id === "done") {
      return (
        <section key={id} className="tasks-group tasks-group--done" aria-label="Done">
          <button type="button" className="tasks-group-label tasks-group-toggle" aria-expanded={doneExpanded} onClick={() => setDoneOpen((v) => !v)} disabled={show === "done" || words.length > 0}>
            <ChevronRight size={13} className={doneExpanded ? "is-open" : ""} aria-hidden="true" />
            Done
            <span className="tasks-group-count">{items.length}</span>
          </button>
          <Collapse open={doneExpanded}>
            <div className="tasks-rows">{rows}</div>
          </Collapse>
        </section>
      );
    }
    return (
      <section key={id} className={`tasks-group tasks-group--${id}`} aria-label={TASK_GROUP_LABELS[id]}>
        <h3 className="tasks-group-label">
          {TASK_GROUP_LABELS[id]}
          <span className="tasks-group-count">{items.length}</span>
        </h3>
        <div className="tasks-rows">{rows}</div>
      </section>
    );
  };

  return (
    <ListPage
      id="tasks-title"
      title="Tasks"
      description="Todos, reminders and work, as a list by time or a board by status."
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder="Search tasks…"
      searchLabel="Search tasks"
      tabs={{ label: "View", value: view, onChange: changeView, options: VIEWS.map((v) => ({ ...v })) }}
      filters={
        <>
          {/* Open / Done is the List's: the Board has a column for each. It keeps its place there (first, so the
              gap it leaves is on the open side of the row), and the other two never move. */}
          <ListFilter
            className={`tasks-filter tasks-filter--show${board ? " list-head-reserved" : ""}`}
            label="Show"
            title="Open tasks, done ones, or both"
            icon={Eye}
            value={show}
            options={SHOW_OPTIONS}
            onChange={setShow}
          />
          <ListFilter className="tasks-filter" label="Assignee" title="Whose tasks" icon={UserRound} value={who} options={WHO_OPTIONS} onChange={setWho} />
          <ListFilter className="tasks-filter" label="Label" title="Show one label" icon={Tag} value={label} options={labelOptions} onChange={setLabel} />
        </>
      }
      primary={{ label: "New Task", icon: Plus, onClick: () => { addRef.current?.focus(); addRef.current?.scrollIntoView({ block: "center" }); } }}
      mobileFilters={
        <>
          <SheetOptions label="Assignee" value={who} onChange={setWho} options={[{ value: "all", label: "Anyone" }, { value: "me", label: "Mine" }, { value: "agents", label: "Agents'" }, { value: "none", label: "No one's" }]} />
          {!board && <SheetOptions label="Show" value={show} onChange={setShow} options={[{ value: "all", label: "All" }, { value: "open", label: "Open" }, { value: "done", label: "Done" }]} />}
          {labels.length > 0 && (
            <SheetOptions label="Label" value={label} onChange={setLabel} options={[{ value: "all", label: "All" }, ...labels.map((l) => ({ value: l.label, label: `#${l.label}`, count: l.count }))]} />
          )}
        </>
      }
      mobileActiveFilters={activeFilters}
      onResetFilters={() => { setLabel("all"); setWho("all"); setShow("all"); }}
      onRefresh={refreshTasks}
      mobileHidden={openTaskRecord !== undefined}
    >
      <div className="tasks-page" data-view={view}>
        <QuickAdd now={now} timeZone={timeZone} inputRef={addRef} onAdded={onAdded} defaultAssignee={board ? ASSIGNEE_ME : null} />

        {!loaded && <div className="sop-panel-empty">Loading…</div>}
        {loaded && failed && tasks.length === 0 && <div className="sop-panel-empty">Couldn't load your tasks. They'll appear when the server answers.</div>}

        {loaded && !failed && tasks.length === 0 && !board && (
          <div className="sop-panel-zero">
            <ListTodo size={32} className="sop-panel-zero-icon" />
            <p>Nothing to do yet.</p>
            <p className="sop-panel-zero-sub">
              Type a task above and press Enter. Say when, and it becomes a reminder: “call the bank tomorrow 3pm”.
            </p>
          </div>
        )}

        {board ? (
          loaded && <TasksBoard tasks={matching} now={now} timeZone={timeZone} openId={openId} onOpen={open} filtering={filtering} />
        ) : (
          <>
            {loaded && tasks.length > 0 && shown.length === 0 && (
              <div className="sop-panel-empty">{words.length > 0 ? `No tasks match "${query.trim()}".` : filtering ? "No tasks match these filters." : "No tasks."}</div>
            )}
            {groups.map((group) => renderGroup(group.id, group.tasks))}
          </>
        )}
      </div>

      {openTaskRecord && <TaskSheet key={openTaskRecord.id} task={openTaskRecord} now={now} timeZone={timeZone} onClose={close} onDelete={remove} />}
    </ListPage>
  );
}
