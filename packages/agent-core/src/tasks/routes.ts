/**
 * The `/tasks/` routes (docs/design/tasks.md §7, phase 1). Mounted at `/tasks/` in server.ts.
 *
 *   GET    /tasks/?status=&label=&q=&assignee=&comments=1
 *                                      open tasks and the last 30 days' done ones, with the labels in use
 *                                      (assignee: me | agents | none | an id; comments=1 with q: comments
 *                                      count too, and `commentMatches` says which comment found a task)
 *   POST   /tasks/                     create: fields, a quick-add `line` to read, or both
 *   GET    /tasks/:id                  one task
 *   GET    /tasks/number/:n            one task by its number ("T-12"), however long ago it closed
 *   PATCH  /tasks/:id                  change fields
 *   DELETE /tasks/:id                  delete (kept for a week, then gone)
 *   POST   /tasks/:id/restore          undo a delete
 *   GET    /tasks/:id/activity         who changed what
 *   POST   /tasks/:id/activity/:entry/undo   take one of those changes back
 *   GET    /tasks/:id/comments?before=&limit=   its comments, oldest first: the latest page, or the one before a comment
 *   POST   /tasks/:id/comments         {body}: add one, as the user
 *   PATCH  /tasks/:id/comments/:c      {body}: edit one of the user's own
 *   DELETE /tasks/:id/comments/:c      delete one (kept out of sight until the task is purged)
 *   GET    /tasks/:id/runs             its runs, newest first
 *   POST   /tasks/:id/run              run again (a task with an agent on it and nothing going)
 *   POST   /tasks/:id/stop             stop its run
 *   POST   /tasks/parse                {line}: how a quick-add line will be read; with `field`
 *                                      ("due" | "remind"): one date or time typed into that field
 *   GET    /tasks/events               SSE: {type: changed | reminders | ping}
 *
 * - **Local-origin guard.** Every route that takes a body takes only JSON and, when the browser
 *   names an origin, a local one (`refuseForeignWrite`, the rule the MCP, code and notes routes
 *   use), `parse` included: these routes start agent runs.
 * - **Off until used.** Until the first task is created, reads answer empty and no `tasks.db` exists.
 * - Errors are `{error, code}`.
 *
 * Giving a task to an agent through `POST /` or `PATCH` starts it (tasks/runs.ts): that is why writes are local-origin only.
 */

import { Hono, type Context } from "hono";
import { stream as honoStream } from "hono/streaming";
import type { TaskEvent } from "@rye/shared";
import { refuseForeignWrite } from "../code/routes.js";
import { TaskError, type TasksService } from "./service.js";

function fail(c: Context, err: unknown): Response {
  if (err instanceof TaskError) return c.json({ error: err.message, code: err.code }, err.status);
  console.error(`[${new Date().toISOString()}] [tasks] ${c.req.method} ${c.req.path} failed:`, err);
  return c.json({ error: err instanceof Error ? err.message : String(err), code: "failed" }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => undefined);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TaskError("The body must be a JSON object.");
  return body as Record<string, unknown>;
}

function taskId(c: Context): number {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) throw new TaskError("There is no such task.", 404, "not_found");
  return id;
}

/** How often `/tasks/events` says it is alive. The web app gives up on a stream silent for a few of these (utils/tasksApi.ts). */
const HEARTBEAT_MS = 10_000;

export function tasksRoutes(service: () => TasksService): Hono {
  const r = new Hono();

  const read = (handler: (c: Context, tasks: TasksService) => unknown) => (c: Context) => {
    try {
      return c.json(handler(c, service()) as object);
    } catch (err) {
      return fail(c, err);
    }
  };
  const write = (handler: (c: Context, tasks: TasksService, body: Record<string, unknown>) => unknown, takesBody = true) => async (c: Context) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return c.json(handler(c, service(), takesBody ? await jsonBody(c) : {}) as object);
    } catch (err) {
      return fail(c, err);
    }
  };

  r.get("/", read((c, tasks) => {
    const status = c.req.query("status");
    if (status !== undefined && status !== "open" && status !== "done" && status !== "all") throw new TaskError('status is "open", "done" or "all".');
    return tasks.list({ status, label: c.req.query("label"), q: c.req.query("q"), assignee: c.req.query("assignee"), comments: c.req.query("comments") === "1" });
  }));

  r.post("/", write((_c, tasks, body) => ({ task: tasks.create(body) })));

  r.post("/parse", write((_c, tasks, body) => {
    if (typeof body.line !== "string") throw new TaskError("line must be text.");
    if (body.field === undefined) return tasks.parse(body.line);
    if (body.field !== "due" && body.field !== "remind") throw new TaskError('field is "due" or "remind".');
    return { when: tasks.parseWhen(body.line, body.field) };
  }));

  // Changes and reminders as they happen. The stream stays open; a `ping` every 10 s keeps it past
  // idle timeouts and finds a tab that went away. While it is open the tab counts as listening,
  // which is what sends a due reminder here rather than to the operating system.
  r.get("/events", (c) => {
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return honoStream(c, async (stream) => {
      const queue: TaskEvent[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      let unsubscribe = () => {};
      const stop = () => {
        open = false;
        // At once, not when the loop next runs: a closed tab must stop counting as a listener.
        unsubscribe();
        wake?.();
      };
      unsubscribe = service().subscribe((event) => {
        queue.push(event);
        wake?.();
      });
      stream.onAbort(stop);
      // A real event, not a comment: the page can only see events, and it takes a stream that has gone quiet
      // for a dead one (a dev proxy keeps the page's side open when Rye restarts) and opens another.
      const heartbeat = setInterval(() => {
        void stream.write(`data: ${JSON.stringify({ type: "ping" } satisfies TaskEvent)}\n\n`).catch(stop);
      }, HEARTBEAT_MS);
      try {
        await stream.write(": listening\n\n");
        while (open) {
          while (queue.length > 0 && open) await stream.write(`data: ${JSON.stringify(queue.shift())}\n\n`);
          if (!open) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      } catch {
        // The tab went away mid-write.
      } finally {
        clearInterval(heartbeat);
        stop();
      }
    });
  });

  r.get("/:id{[0-9]+}", read((c, tasks) => ({ task: tasks.get(taskId(c)) })));
  // A task by its number ("T-12"), however long ago it closed: the CLI's way in (`rye task show T-12`). A number
  // never issued, a deleted task's or a purged one's is 404.
  r.get("/number/:n{[0-9]+}", read((c, tasks) => {
    const n = Number(c.req.param("n"));
    if (!Number.isSafeInteger(n) || n <= 0) throw new TaskError("There is no such task.", 404, "not_found");
    return { task: tasks.getByNumber(n) };
  }));
  r.get("/:id{[0-9]+}/activity", read((c, tasks) => ({ activity: tasks.activity(taskId(c)) })));
  r.patch("/:id{[0-9]+}", write((c, tasks, body) => ({ task: tasks.update(taskId(c), body) })));
  r.delete("/:id{[0-9]+}", write((c, tasks) => {
    tasks.remove(taskId(c));
    return { deleted: true };
  }, false));
  r.post("/:id{[0-9]+}/restore", write((c, tasks) => ({ task: tasks.restore(taskId(c)) }), false));
  // Runs: a task given to an agent runs in the background (tasks/runs.ts). Assigning starts one; these are
  // Run again and Stop, and the history.
  r.get("/:id{[0-9]+}/runs", read((c, tasks) => ({ runs: tasks.runsOf(taskId(c)) })));
  r.post("/:id{[0-9]+}/run", write((c, tasks) => ({ task: tasks.run(taskId(c)) }), false));
  r.post("/:id{[0-9]+}/stop", write((c, tasks) => ({ task: tasks.stop(taskId(c)) }), false));
  // Takes back one logged change (an agent's edit to the user's task): `task` is null when that deleted it.
  r.post("/:id{[0-9]+}/activity/:entry{[0-9]+}/undo", write((c, tasks) => ({ task: tasks.undo(taskId(c), Number(c.req.param("entry"))) }), false));
  // The thread: the latest page (or the page before `before`, a comment's id), then add, edit and delete.
  r.get("/:id{[0-9]+}/comments", read((c, tasks) => {
    const number = (name: string) => {
      const raw = c.req.query(name);
      if (raw === undefined || raw === "") return undefined;
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n <= 0) throw new TaskError(`${name} must be a positive whole number.`);
      return n;
    };
    return tasks.comments(taskId(c), { before: number("before"), limit: number("limit") });
  }));
  r.post("/:id{[0-9]+}/comments", write((c, tasks, body) => ({ comment: tasks.addComment(taskId(c), body.body) })));
  r.patch("/:id{[0-9]+}/comments/:comment{[0-9]+}", write((c, tasks, body) => ({ comment: tasks.editComment(taskId(c), Number(c.req.param("comment")), body.body) })));
  r.delete("/:id{[0-9]+}/comments/:comment{[0-9]+}", write((c, tasks) => {
    tasks.removeComment(taskId(c), Number(c.req.param("comment")));
    return { deleted: true };
  }, false));

  r.notFound((c) => c.json({ error: "Not found.", code: "not_found" }, 404));
  return r;
}
