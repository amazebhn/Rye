import React, { useEffect, useState } from "react";
import { Check, CircleAlert, CirclePause, Hourglass, MessageSquare, Play, Square } from "lucide-react";
import { ASSIGNEE_ME, effortLabel, isClosed, isLiveRun, type Task, type TaskRun, type TaskRunState } from "@rye/shared";
import { formatCost } from "../code/codeFormat";
import { openRunChat as openChat, runTask, stopTask, taskRuns, whenLabelFull } from "../../utils/tasksApi";
import { dismissTaskToast, showTaskToast } from "./TaskToasts";

/*
 * A task's run (docs/design/tasks.md §4): a task given to Rye or an agent is worked on by the server, in a chat
 * of its own, with no tab needed. This file is how a run looks wherever a task is drawn:
 *
 *   - `RunChip`: the one small word on a row of the List ("Running", "Queued", "Paused"…);
 *   - `RunLine`: a card's line on the Board: where it stands, what it asked or found, and Stop / Run again;
 *   - `RunsField`: the opened task's Runs: each run's time, how it ended, what it cost and its chat.
 *
 * The states are the server's (`TaskRunState`). Only a run that says something still true is shown: one going
 * now, or the last one of a task that is still its agent's (a task taken back by the user doesn't keep saying
 * "Stopped").
 */

const STATE_LABEL: Record<TaskRunState, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for you",
  paused: "Paused",
  done: "Done",
  unfinished: "Finished without closing the task",
  stopped: "Stopped",
  failed: "Failed",
  interrupted: "Interrupted",
};

/** How long a run took (or has taken): "40s", "3m", "1h 5m". */
function elapsed(run: TaskRun, now: number): string | null {
  if (run.startedAt === null) return null;
  const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The run a task's row or card should show, if any. */
export function shownRun(task: Task): TaskRun | null {
  const run = task.run;
  if (!run) return null;
  if (isLiveRun(run)) return run;
  // What a finished run found belongs to the task it closed.
  if (run.state === "done") return isClosed(task) ? run : null;
  // An ending that wants something from the user, while the task is still open and still that agent's.
  return !isClosed(task) && task.assignee === run.assignee ? run : null;
}

/** Whether Run again makes sense: an agent is on it, it is open, and nothing is going. */
export function canRunAgain(task: Task): boolean {
  return task.assignee !== null && task.assignee !== ASSIGNEE_ME && !isClosed(task) && !isLiveRun(task.run);
}

/** Opens the run's chat; says so when the chat has been deleted since. */
export function openRunChat(run: TaskRun): void {
  void openChat(run.chatId).then((found) => {
    if (found) return;
    const key = `run-chat-gone-${run.id}`;
    showTaskToast({ key, icon: "alert", title: "That run's chat was deleted", detail: "What it found is still on the task.", actions: [{ label: "OK", onClick: () => dismissTaskToast(key) }], timeoutMs: 6_000 });
  });
}

function StateIcon({ state }: { state: TaskRunState }) {
  if (state === "running") return <span className="activity-spinner task-run-spinner" aria-hidden="true" />;
  if (state === "queued") return <Hourglass size={12} aria-hidden="true" />;
  if (state === "paused") return <CirclePause size={12} aria-hidden="true" />;
  if (state === "done") return <Check size={12} aria-hidden="true" />;
  if (state === "waiting") return <span className="task-run-dot" aria-hidden="true" />;
  return <CircleAlert size={12} aria-hidden="true" />;
}

/** A row's word for its run. A waiting run isn't drawn here: the row already says "Waiting for you". */
export function RunChip({ task }: { task: Task }) {
  const run = shownRun(task);
  if (!run || run.state === "waiting" || run.state === "done") return null;
  const short = run.state === "unfinished" ? "Not closed" : STATE_LABEL[run.state];
  return (
    <span className={`task-chip task-run-chip is-${run.state}`} title={run.outcome ? `${STATE_LABEL[run.state]}: ${run.outcome}` : STATE_LABEL[run.state]}>
      <StateIcon state={run.state} />
      {short}
    </span>
  );
}

/** Stop and Run again, as one small button each; `onError` gets what went wrong. */
function RunButtons({ task, run, showChat = true }: { task: Task; run: TaskRun | null; showChat?: boolean }) {
  const [busy, setBusy] = useState(false);
  const act = (fn: (id: number) => Promise<unknown>) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    void fn(task.id).catch(() => {}).finally(() => setBusy(false));
  };
  const live = isLiveRun(run);
  return (
    <span className="task-run-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {run && showChat && (
        <button
          type="button"
          className="task-run-btn"
          onClick={(e) => {
            e.stopPropagation();
            openRunChat(run);
          }}
          title={run.state === "waiting" ? "Answer in its chat" : run.state === "paused" ? "Continue in its chat" : "Open its chat"}
          aria-label={run.state === "waiting" ? `Answer “${task.title}” in its chat` : `Open the chat of “${task.title}”`}
        >
          <MessageSquare size={13} aria-hidden="true" />
          {run.state === "waiting" && <span>Answer</span>}
          {run.state === "paused" && <span>Continue</span>}
        </button>
      )}
      {live && (
        <button type="button" className="task-run-btn" onClick={act(stopTask)} disabled={busy} title="Stop this run" aria-label={`Stop “${task.title}”`}>
          <Square size={11} aria-hidden="true" />
          {/* Beside Answer or Continue, which is what the run is waiting for, Stop is its icon alone. */}
          {!(showChat && (run?.state === "waiting" || run?.state === "paused")) && <span>Stop</span>}
        </button>
      )}
      {!live && canRunAgain(task) && (
        <button type="button" className="task-run-btn" onClick={act(runTask)} disabled={busy} title="Start a new run" aria-label={`Run “${task.title}” again`}>
          <Play size={11} aria-hidden="true" />
          <span>{run ? "Run again" : "Run"}</span>
        </button>
      )}
    </span>
  );
}

/** A card's run: where it stands, what it asked or found (two lines at most), and what can be done about it. */
export function RunLine({ task, now }: { task: Task; now: number }) {
  const run = shownRun(task);
  if (!run) return null;
  // The clock here ticks by the minute, so a run's first minute shows no time rather than a stale "12s".
  const time = run.state === "running" && run.startedAt !== null && now - run.startedAt >= 60_000 ? elapsed(run, now) : null;
  // A paused run's outcome only repeats its state, as a plain "Stopped." does; a running one has none.
  const outcome = run.state === "paused" || run.state === "queued" || run.state === "running" || run.outcome === `${STATE_LABEL[run.state]}.` ? "" : run.outcome;
  // The head is one short line beside its buttons, so the long state is said in the words under it.
  const words = run.state === "unfinished" ? `${STATE_LABEL.unfinished}. ${outcome}`.trim() : outcome;
  return (
    <div className={`task-run-line is-${run.state}`}>
      <div className="task-run-head">
        <span className="task-run-state">
          <StateIcon state={run.state} />
          {run.state === "done" ? "Outcome" : run.state === "unfinished" ? "Not closed" : STATE_LABEL[run.state]}
          {time && <span className="task-run-time"> · {time}</span>}
        </span>
        <RunButtons task={task} run={run} />
      </div>
      {words && <p className="task-run-words">{words}</p>}
    </div>
  );
}

/** The opened task's Runs: the newest first, each with when it ran, how it ended, its cost and its chat. */
export function RunsField({ task, now, timeZone }: { task: Task; now: number; timeZone: string }) {
  const [runs, setRuns] = useState<TaskRun[] | null>(null);
  const latest = task.run;
  useEffect(() => {
    if (!latest) {
      setRuns(null);
      return;
    }
    const controller = new AbortController();
    taskRuns(task.id, controller.signal).then(setRuns).catch(() => {});
    return () => controller.abort();
    // Re-read when the latest run moves on.
  }, [task.id, latest?.id, latest?.state, latest?.outcome, latest?.costUsd]);
  if (!latest && !canRunAgain(task)) return null;
  // Until the list is here, the latest run is already known from the task.
  const list = runs ?? (latest ? [latest] : []);
  return (
    <section className="task-runs" aria-label="Runs">
      <div className="task-runs-head">
        <span className="task-field-label">
          <Play size={13} aria-hidden="true" />
          Runs
        </span>
        <RunButtons task={task} run={latest} showChat={false} />
      </div>
      {list.length === 0 ? (
        <p className="task-runs-empty">It hasn't run yet.</p>
      ) : (
        <ol className="task-runs-list">
          {list.map((run) => {
            // A run still going shows its time once it is worth a minute (the clock here ticks by the minute).
            const took = run.endedAt !== null || (run.startedAt !== null && now - run.startedAt >= 60_000) ? elapsed(run, now) : null;
            return (
              <li key={run.id} className={`task-runs-item is-${run.state}`}>
                <button type="button" className="task-runs-row" onClick={() => openRunChat(run)} title="Open this run's chat">
                  <span className="task-runs-state">
                    <StateIcon state={run.state} />
                    {STATE_LABEL[run.state]}
                  </span>
                  <span className="task-runs-meta">
                    {whenLabelFull(run.startedAt ?? run.queuedAt, false, now, timeZone)}
                    {took && ` · ${took}`}
                    {run.costUsd > 0 && ` · ${formatCost(run.costUsd)}`}
                    {/* The effort its model was asked for, from the task's priority (absent: the model's default). */}
                    {run.effort && ` · ${effortLabel(run.effort)} effort`}
                  </span>
                  <MessageSquare size={13} className="task-runs-chat" aria-hidden="true" />
                </button>
                {run.outcome && run.state !== "paused" && run.outcome !== `${STATE_LABEL[run.state]}.` && <p className="task-runs-outcome">{run.outcome}</p>}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
