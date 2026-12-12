/**
 * A task's runs (docs/design/tasks.md §4): giving a task to Rye or to a custom agent starts it, at
 * once and with no browser tab, as a **background chat run** (chat/background.ts). This file is the
 * part that knows about tasks: what the agent is told, what a run's state does to its task, and the
 * record of each run (`task_runs`).
 *
 * **What starts a run.** The user assigning a task to an agent (`TasksService.create`/`update`
 * with `start`, which the routes always pass and the agent's tools pass only when the user asked
 * in that chat), and Run again. Nothing else: an agent putting itself on a task it is working on in
 * a chat doesn't start a second copy of itself, and nothing re-runs by itself (schedules are phase 4).
 *
 * **What a run does to its task:**
 *
 *   queued       waiting for a slot (`[tasks] max_parallel`, 2); the task stays where it was
 *   running      the task moves to Doing
 *   waiting      the agent asked the user something: the task moves to Waiting for you, the user is
 *                told (a notification, or the OS's when no tab is open), and answering in the run's
 *                chat continues it
 *   paused       the tool-round limit, as in any chat: Continue in the chat carries on
 *   done         the agent closed the task (`complete_task_tool`); its outcome is kept on the run
 *   unfinished   the agent stopped answering without closing the task: it stays in Doing
 *   stopped      the user stopped it, reassigned or unassigned the task, closed it, or deleted it
 *   failed       the run hit an error
 *   interrupted  Rye was restarted while it ran (`recover`): closed cleanly, never restarted
 *
 * The run's chat is linked on the task (a `chat` link carrying the run's id) and titled from it.
 * Status changes a run makes are logged in the task's activity under the agent's name, like any
 * other change it makes.
 *
 * **Effort.** Each turn asks its model for the reasoning effort the task's priority maps to, read as the
 * turn starts (`effortForPriority`: low → medium, medium → high, high and urgent → xhigh, none → the
 * provider's default), and the run records the latest (`TaskRun.effort`).
 */

import { ASSIGNEE_ME, ASSIGNEE_RYE, effortForPriority, formatTaskRef, isClosed, isLiveRun, type ModelEffort, type Task, type TaskLink, type TaskRun, type TaskRunNotice, type TaskRunState } from "@rye/shared";
import type { BackgroundRunInfo, BackgroundRuns } from "../chat/background.js";
import type { TaskStore } from "./store.js";

/** What the runs need from the service that owns them. */
export interface TaskRunsHost {
  store(): TaskStore | null;
  /** A change made by a run to its own task: logged, announced, and not looked at again for starting runs. */
  applyFromRun(id: number, patch: Record<string, unknown>, actor: string): Task | null;
  /** Tell the tabs the tasks changed. */
  tasksChanged(ids: number[]): void;
  /** Tell the tabs a chat changed (and which chats are being worked in). */
  chatsChanged(chatId: string, running: string[]): void;
  /** Tell the user: the tabs if any is open, else the operating system. */
  notice(notice: TaskRunNotice): void;
  assigneeName(assignee: string | null): string;
  now(): number;
}

export interface TaskRunsOptions {
  background: BackgroundRuns;
  /** The model a custom agent runs on, when it has its own. */
  agentModel?: (agentId: string) => string | undefined;
  /** What a link points at, read in for the agent: a chat's last reply, a note's text. Null: just name it. */
  readLink?: (link: TaskLink) => string | null;
}

export class TaskRunError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409, readonly code = "invalid") {
    super(message);
  }
}

const isAgent = (assignee: string | null): assignee is string => assignee !== null && assignee !== ASSIGNEE_ME;
const LINK_TEXT_MAX = 2_000;
const OUTCOME_MAX = 300;

/** The first sentence or line of a reply, as an outcome line. */
/**
 * A provider's error in words: `404: {"message":"model 'llama3.1' not found"}` (or `{"error": {"message": …}}`)
 * reads "model 'llama3.1' not found (404)", not as raw JSON on a card. Anything else is returned unchanged.
 */
export function readableRunError(error: string): string {
  const m = /^\s*(?:(\d{3})\s*:?\s*)?(\{[\s\S]*\})\s*$/.exec(error);
  if (!m) return error;
  try {
    const body = JSON.parse(m[2]) as { message?: unknown; error?: unknown };
    const inner = typeof body.error === "object" && body.error !== null ? (body.error as { message?: unknown }).message : body.error;
    const message = typeof body.message === "string" ? body.message : typeof inner === "string" ? inner : null;
    if (!message) return error;
    return m[1] ? `${message} (${m[1]})` : message;
  } catch {
    return error;
  }
}

export function firstLine(text: string): string {
  const line = text.replace(/```[\s\S]*?(```|$)/g, " ").split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/[*`]/g, "").trim()).find((l) => l.length > 0) ?? "";
  const sentence = /^(.{20,}?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return sentence.length > OUTCOME_MAX ? `${sentence.slice(0, OUTCOME_MAX - 1).trimEnd()}…` : sentence;
}

/**
 * What the agent is told when a task's run starts: the one line of context (§4.1), then the task
 * as the user wrote it, then what its links point at.
 */
export function taskPrompt(task: Task, readLink?: (link: TaskLink) => string | null): string {
  const out = [
    `You're working on a task from the user's Tasks page (task ${formatTaskRef(task)}). When it's done, call complete_task_tool with id ${formatTaskRef(task)} and a short outcome; if you need the user, ask.`,
    "",
    `# ${task.title}`,
  ];
  if (task.notes.trim()) out.push("", task.notes.trim());
  // Earlier runs' chats are the task's history, not its brief.
  const links = task.links.filter((link) => link.run === undefined);
  if (links.length > 0) {
    out.push("", "Linked to the task:");
    for (const link of links) {
      const name = link.title ? `${link.title} (${link.type}: ${link.ref})` : `${link.type}: ${link.ref}`;
      const text = readLink?.(link)?.trim();
      if (!text) out.push(`- ${name}`);
      else out.push(`- ${name}:`, "", ...(text.length > LINK_TEXT_MAX ? `${text.slice(0, LINK_TEXT_MAX)}…` : text).split("\n").map((l) => `  > ${l}`), "");
    }
  }
  return out.join("\n").trim();
}

export class TaskRuns {
  /** What each run had cost before this process picked it up, so a restart doesn't count from zero. */
  private readonly costBase = new Map<number, number>();

  constructor(private readonly host: TaskRunsHost, private readonly options: TaskRunsOptions) {
    options.background.onChange((info) => this.onBackground(info));
    options.background.effortFrom((chatId) => this.turnEffort(chatId));
  }

  /**
   * The reasoning effort a run's next turn asks its model for: the task's priority as it is now
   * (`effortForPriority`), so raising it counts from the next turn (after Continue, or an answer). Recorded
   * on the run. Null for a chat that isn't a task's run, and for a task with no priority.
   */
  private turnEffort(chatId: string): ModelEffort | null {
    const store = this.host.store();
    const run = store?.runForChat(chatId);
    if (!store || !run) return null;
    const effort = effortForPriority(store.get(run.taskId)?.priority);
    if (effort !== run.effort) store.updateRun(run.id, { effort });
    return effort;
  }

  private store(): TaskStore {
    const store = this.host.store();
    if (!store) throw new TaskRunError("There is no such task.", 404, "not_found");
    return store;
  }

  private agentId(assignee: string): string | null {
    return assignee === ASSIGNEE_RYE ? null : assignee;
  }

  /** Who answers in a run's chat, for a message sent into it after a restart. */
  contextFor(chatId: string): { agentId: string | null; model?: string } | null {
    const run = this.host.store()?.runForChat(chatId);
    if (!run) return null;
    const agentId = this.agentId(run.assignee);
    const model = agentId ? this.options.agentModel?.(agentId) : undefined;
    return { agentId, ...(model ? { model } : {}) };
  }

  runs(taskId: number): TaskRun[] {
    return this.host.store()?.runs(taskId) ?? [];
  }

  // ── What changes to a task mean for its run ───────────────────────────────

  /**
   * Called after a task is created or changed by someone other than its own run. A new assignee
   * stops the run that was going (it was the old one's); an agent assignee starts one when `start`
   * says the user is behind it. Closing a task stops its run.
   */
  taskChanged(before: Task | null, after: Task, actor: string, start: boolean): void {
    const store = this.host.store();
    if (!store) return;
    const live = isLiveRun(after.run) ? after.run : null;
    const reassigned = (before?.assignee ?? null) !== after.assignee;
    // The run closing its own task (complete_task_tool) is the run finishing, not something to stop it for.
    const closedByOther = isClosed(after) && !(before && isClosed(before)) && actor !== live?.assignee;
    if (live && (reassigned || closedByOther)) this.end(live, "stopped", reassigned ? "The task was given to someone else." : "The task was closed.");
    if (reassigned && start && isAgent(after.assignee) && !isClosed(after)) this.start(store.get(after.id) ?? after);
  }

  /** The task was deleted: whatever was running for it stops. */
  taskRemoved(task: Task): void {
    if (isLiveRun(task.run)) this.end(task.run!, "stopped", "The task was deleted.");
  }

  // ── Starting and stopping ─────────────────────────────────────────────────

  /** Starts a run of the task for its assignee. The caller has checked it has an agent on it. */
  start(task: Task): TaskRun {
    const store = this.store();
    if (!isAgent(task.assignee)) throw new TaskRunError("Give the task to Rye or an agent first: there is nobody to run it.", 409, "no_agent");
    const agentId = this.agentId(task.assignee);
    const model = agentId ? this.options.agentModel?.(agentId) : undefined;
    const info = this.options.background.start({
      title: task.title,
      message: taskPrompt(task, this.options.readLink),
      // The chat opens with the task as the user wrote it, not with the instructions round it.
      shown: task.notes.trim() ? `${task.title}\n\n${task.notes.trim()}` : task.title,
      agentId,
      ...(model ? { model } : {}),
    });
    const run = store.insertRun({ taskId: task.id, chatId: info.chatId, assignee: task.assignee, queuedAt: this.host.now() });
    const number = store.runs(task.id).length;
    const link: TaskLink = { type: "chat", ref: info.chatId, title: number > 1 ? `Run ${number}` : "Run", run: run.id };
    this.host.applyFromRun(task.id, { links: [...task.links, link] }, task.assignee);
    this.host.chatsChanged(info.chatId, this.options.background.running());
    return run;
  }

  /** Run again: a fresh run (and chat) of a task that has an agent on it and nothing going. */
  runAgain(taskId: number): TaskRun {
    const store = this.store();
    let task = store.get(taskId);
    if (!task) throw new TaskRunError("There is no such task.", 404, "not_found");
    if (isLiveRun(task.run)) throw new TaskRunError("It is already running. Stop it first, or answer it in its chat.", 409, "busy");
    if (!isAgent(task.assignee)) throw new TaskRunError("Give the task to Rye or an agent first: there is nobody to run it.", 409, "no_agent");
    // Running a finished task again reopens it.
    if (isClosed(task)) task = this.host.applyFromRun(taskId, { status: "open" }, "user") ?? task;
    return this.start(task);
  }

  /** Stops the task's run, wherever it stands. False when nothing was going. */
  stop(taskId: number): boolean {
    const run = this.host.store()?.latestRun(taskId);
    if (!run || !isLiveRun(run)) return false;
    this.end(run, "stopped", "Stopped.");
    return true;
  }

  /** Ends a run from outside (stopped, interrupted): the turn is aborted if one is going, and the record closed. */
  private end(run: TaskRun, state: Extract<TaskRunState, "stopped" | "interrupted">, outcome: string): void {
    const store = this.host.store();
    if (!store) return;
    // Closed first, so the background run's own "stopped" (which arrives after) finds nothing left to do.
    store.updateRun(run.id, { state, endedAt: this.host.now(), outcome });
    this.options.background.stop(run.chatId);
    this.options.background.closeInterrupted(run.chatId);
    const task = store.get(run.taskId);
    // It isn't waiting for the user any more.
    if (task && task.status === "waiting") this.host.applyFromRun(task.id, { status: "doing" }, run.assignee);
    this.host.tasksChanged([run.taskId]);
    this.host.chatsChanged(run.chatId, this.options.background.running());
  }

  /**
   * After a restart: runs that were queued or working when Rye stopped are closed as interrupted,
   * their chats' open replies closed where they stood. Nothing is started again.
   */
  recover(): number {
    const store = this.host.store();
    if (!store) return 0;
    const cut = store.unfinishedRuns();
    for (const run of cut) {
      store.updateRun(run.id, { state: "interrupted", endedAt: this.host.now(), outcome: "Rye was restarted while it ran." });
      this.options.background.closeInterrupted(run.chatId);
    }
    if (cut.length > 0) this.host.tasksChanged(cut.map((r) => r.taskId));
    return cut.length;
  }

  // ── What the run's progress means for the task ────────────────────────────

  private onBackground(info: BackgroundRunInfo): void {
    const store = this.host.store();
    const run = store?.runForChat(info.chatId);
    // Every chat a run works in is worth telling the tabs about, a task's or not.
    this.host.chatsChanged(info.chatId, this.options.background.running());
    if (!store || !run) return;
    if (!this.costBase.has(run.id)) this.costBase.set(run.id, run.costUsd);
    const costUsd = this.costBase.get(run.id)! + info.costUsd;
    // Ended from outside (Stop, a reassignment, a restart): the record says so already and stays that way,
    // unless the user has sent into its chat again and it is working once more.
    const closedOutside = (run.state === "stopped" || run.state === "interrupted") && info.state !== "running" && info.state !== "queued";
    if (closedOutside) {
      if (costUsd !== run.costUsd) store.updateRun(run.id, { costUsd });
      return;
    }
    const task = store.get(run.taskId);
    const now = this.host.now();
    const by = this.host.assigneeName(run.assignee);
    const notice = (kind: TaskRunNotice["kind"], body: string) => {
      if (task) this.host.notice({ kind, taskId: task.id, chatId: run.chatId, title: task.title, body, by });
    };

    switch (info.state) {
      case "queued":
        if (run.state !== "queued") store.updateRun(run.id, { state: "queued", endedAt: null, costUsd });
        break;
      case "running": {
        const starting = run.state !== "running";
        store.updateRun(run.id, { state: "running", startedAt: run.startedAt ?? now, endedAt: null, costUsd });
        if (starting && task && (task.status === "open" || task.status === "waiting")) this.host.applyFromRun(task.id, { status: "doing" }, run.assignee);
        break;
      }
      case "waiting": {
        const question = info.prompt?.question ?? "It needs you.";
        if (run.state !== "waiting") {
          store.updateRun(run.id, { state: "waiting", costUsd, outcome: firstLine(question) });
          if (task && !isClosed(task) && task.status !== "waiting") this.host.applyFromRun(task.id, { status: "waiting" }, run.assignee);
          notice("waiting", question);
        }
        break;
      }
      case "paused":
        if (run.state !== "paused") store.updateRun(run.id, { state: "paused", costUsd, outcome: "Paused at the tool-round limit. Continue in its chat." });
        break;
      case "ended": {
        // Closed by the agent: done, with what it said it did. Otherwise it just stopped answering.
        const closed = task ? isClosed(task) : false;
        const said = closed && task ? this.recordedOutcome(store, task.id, run) : "";
        const outcome = said || firstLine(info.lastReply);
        store.updateRun(run.id, { state: closed ? "done" : "unfinished", endedAt: now, costUsd, outcome });
        notice("done", closed ? outcome || "Done." : `Finished without closing the task. ${outcome}`.trim());
        break;
      }
      case "failed":
        store.updateRun(run.id, { state: "failed", endedAt: now, costUsd, outcome: firstLine(info.error ? readableRunError(info.error) : "The run failed.") });
        notice("failed", info.error ? readableRunError(info.error) : "The run failed.");
        break;
      case "stopped":
        // A stop that didn't come through `end`: Stop pressed in the run's own chat, or the chat deleted under it.
        store.updateRun(run.id, { state: "stopped", endedAt: now, costUsd, outcome: this.options.background.owns(run.chatId) ? "Stopped." : "Its chat was deleted." });
        if (task && task.status === "waiting") this.host.applyFromRun(task.id, { status: "doing" }, run.assignee);
        break;
    }
    this.host.tasksChanged([run.taskId]);
  }

  /** The outcome the agent gave `complete_task_tool` during this run, from the task's activity. */
  private recordedOutcome(store: TaskStore, taskId: number, run: TaskRun): string {
    const since = run.startedAt ?? run.queuedAt;
    for (const entry of [...store.activity(taskId)].reverse()) {
      if (entry.at < since) break;
      const outcome = (entry.changes as { outcome?: { to?: unknown } }).outcome?.to;
      // The agent's own words for what it did, whole (the tool asks for a sentence or two), on one line.
      if (typeof outcome === "string" && outcome.trim()) {
        const line = outcome.replace(/\s+/g, " ").trim();
        return line.length > OUTCOME_MAX ? `${line.slice(0, OUTCOME_MAX - 1).trimEnd()}…` : line;
      }
    }
    return "";
  }
}
