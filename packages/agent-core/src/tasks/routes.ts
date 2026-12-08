/**
 * The `/tasks/` routes (docs/design/tasks.md §7, phase 1). Mounted at `/tasks/` in server.ts.
 *
 *   GET    /tasks/?status=&label=&q=   open tasks and the last 30 days' done ones, with the labels in use
 *   POST   /tasks/                     create: fields, a quick-add `line` to read, or both
 *   GET    /tasks/:id                  one task
 *   PATCH  /tasks/:id                  change fields
 *   DELETE /tasks/:id                  delete (kept for a week, then gone)
 *   POST   /tasks/:id/restore          undo a delete
 *   GET    /tasks/:id/activity         who changed what
 *   POST   /tasks/parse                {line}: how a quick-add line will be read; with `field`
 *                                      ("due" | "remind"): one date or time typed into that field
 *   GET    /tasks/events               SSE: {type: changed | reminders | ping}
 *
 * - **Local-origin guard.** Every route that takes a body takes only JSON and, when the browser
 *   names an origin, a local one (`refuseForeignWrite`, the rule the MCP, code and notes routes
 *   use), `parse` included: later phases start agent runs from these routes.
 * - **Off until used.** Until the first task is created, reads answer empty and no `tasks.db` exists.
 * - Errors are `{error, code}`.
 *
 * Run and stop (`/tasks/:id/run`, `/stop`, `/runs`) belong to phase 3.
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
    return tasks.list({ status, label: c.req.query("label"), q: c.req.query("q") });
  }));

  r.post("/", write((_c, tasks, body) => ({ task: tasks.create(body) })));

  r.post("/parse", write((_c, tasks, body) => {
    if (typeof body.line !== "string") throw new TaskError("line must be text.");
    if (body.field === undefined) return tasks.parse(body.line);
    if (body.field !== "due" && body.field !== "remind") throw new TaskError('field is "due" or "remind".');
    return { when: tasks.parseWhen(body.line, body.field) };
  }));

  // Changes and reminders as they happen. The stream stays open; a comment every 15 s keeps it past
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
      const heartbeat = setInterval(() => {
        void stream.write(": ping\n\n").catch(stop);
      }, 15_000);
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
  r.get("/:id{[0-9]+}/activity", read((c, tasks) => ({ activity: tasks.activity(taskId(c)) })));
  r.patch("/:id{[0-9]+}", write((c, tasks, body) => ({ task: tasks.update(taskId(c), body) })));
  r.delete("/:id{[0-9]+}", write((c, tasks) => {
    tasks.remove(taskId(c));
    return { deleted: true };
  }, false));
  r.post("/:id{[0-9]+}/restore", write((c, tasks) => ({ task: tasks.restore(taskId(c)) }), false));

  r.notFound((c) => c.json({ error: "Not found.", code: "not_found" }, 404));
  return r;
}
