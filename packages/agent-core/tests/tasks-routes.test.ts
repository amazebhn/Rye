import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Task, TaskActivity, TaskComment, TaskCommentPage, TaskListResponse, TaskParse } from "@rye/shared";
import { tasksRoutes } from "../src/tasks/routes.js";
import { HOUR, NY, tasks, wall, type TempTasks } from "./tasks-test-utils.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function routes(t: TempTasks) {
  const service = t.service();
  const app = tasksRoutes(() => service);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = JSON_HEADERS) =>
    app.request(`http://local${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
  return {
    service,
    get: (path: string) => app.request(`http://local${path}`),
    post: (path: string, body?: unknown) => call("POST", path, body),
    patch: (path: string, body: unknown) => call("PATCH", path, body),
    del: (path: string) => call("DELETE", path),
    call,
    json,
    list: async (query = "") => json<TaskListResponse>(app.request(`http://local/${query}`)),
    create: async (body: unknown) => (await json<{ task: Task }>(call("POST", "/", body))).task,
  };
}

describe("/tasks/ routes", () => {
  test("an unused Rye answers empty and creates nothing", tasks(async (t) => {
    const r = routes(t);
    expect(await r.list()).toEqual({ tasks: [], labels: [], timeZone: NY });
    expect((await r.get("/1")).status).toBe(404);
    expect((await r.get("/1/activity")).status).toBe(404);
    expect((await r.patch("/1", { title: "x" })).status).toBe(404);
    expect((await r.del("/1")).status).toBe(404);
    expect((await r.post("/1/restore")).status).toBe(404);
    expect((await r.post("/parse", { line: "call bank tomorrow 3pm" })).status).toBe(200);
    expect(existsSync(t.dbPath)).toBe(false);
  }));

  test("create from a quick-add line, read, change, list with filters", tasks(async (t) => {
    const r = routes(t);
    const created = await r.post("/", { line: "call bank tomorrow 3pm #money" });
    expect(created.status).toBe(200);
    const { task } = await r.json<{ task: Task }>(created);
    expect(task).toMatchObject({ id: 1, title: "call bank", remindAt: wall("2026-12-09 15:00"), dueAt: null, labels: ["money"], status: "open", createdBy: "user" });
    expect(existsSync(t.dbPath)).toBe(true);

    await r.create({ title: "Paint the fence", notes: "- [ ] buy paint\n- [x] sand it", dueAt: wall("2026-12-12"), dueAllDay: true, labels: ["home"] });
    await r.create({ line: "book flights friday #travel #money" });

    expect((await r.json<{ task: Task }>(r.get("/2"))).task).toMatchObject({ title: "Paint the fence", dueAt: wall("2026-12-12"), dueAllDay: true });

    const patched = await r.patch("/2", { status: "done", notes: "- [x] buy paint\n- [x] sand it" });
    expect(patched.status).toBe(200);
    expect((await r.json<{ task: Task }>(patched)).task).toMatchObject({ status: "done", completedAt: t.clock.now, notes: "- [x] buy paint\n- [x] sand it" });

    const all = await r.list();
    expect(all.tasks.map((x) => x.id)).toEqual([3, 2, 1]);
    expect(all.labels).toEqual([{ label: "money", count: 2 }, { label: "home", count: 1 }, { label: "travel", count: 1 }]);
    expect((await r.list("?status=open")).tasks.map((x) => x.id)).toEqual([3, 1]);
    expect((await r.list("?status=done")).tasks.map((x) => x.id)).toEqual([2]);
    expect((await r.list("?label=money")).tasks.map((x) => x.id)).toEqual([3, 1]);
    expect((await r.list("?q=fence")).tasks.map((x) => x.id)).toEqual([2]);
    expect((await r.list("?view=list&status=open&label=travel")).tasks.map((x) => x.id)).toEqual([3]);
    expect((await r.get("/?status=nope")).status).toBe(400);

    const activity = await r.json<{ activity: TaskActivity[] }>(r.get("/2/activity"));
    expect(activity.activity.map((a) => [a.actor, a.action])).toEqual([["user", "created"], ["user", "completed"]]);
  }));

  test("delete is soft: gone from the list, back with restore", tasks(async (t) => {
    const r = routes(t);
    const task = await r.create({ title: "Mistake" });
    const deleted = await r.del(`/${task.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect((await r.list()).tasks).toEqual([]);
    expect((await r.get(`/${task.id}`)).status).toBe(404);
    expect((await r.del(`/${task.id}`)).status).toBe(404);

    const restored = await r.post(`/${task.id}/restore`);
    expect(restored.status).toBe(200);
    expect((await r.json<{ task: Task }>(restored)).task).toMatchObject({ id: task.id, title: "Mistake" });
    expect((await r.list()).tasks.map((x) => x.id)).toEqual([task.id]);
    expect((await r.post(`/${task.id}/restore`)).status).toBe(404);
  }));

  test("parse: how a line reads, and one date for a field", tasks(async (t) => {
    const r = routes(t);
    const read = await r.json<TaskParse>(r.post("/parse", { line: "review PR friday #work" }));
    expect(read).toMatchObject({ title: "review PR", dueAt: wall("2026-12-11"), dueAllDay: true, remindAt: null, labels: ["work"], past: false });
    expect(read.read.map((p) => [p.kind, p.text])).toEqual([["due", "friday"], ["label", "#work"]]);

    expect(await r.json(r.post("/parse", { line: "tomorrow 3pm", field: "remind" }))).toEqual({ when: { at: wall("2026-12-09 15:00"), allDay: false } });
    expect(await r.json(r.post("/parse", { line: "friday", field: "due" }))).toEqual({ when: { at: wall("2026-12-11"), allDay: true } });
    expect(await r.json(r.post("/parse", { line: "whenever", field: "due" }))).toEqual({ when: null });
    expect((await r.post("/parse", { line: 5 })).status).toBe(400);
    expect((await r.post("/parse", { line: "x", field: "start" })).status).toBe(400);
    expect((await r.post("/parse", {})).status).toBe(400);
  }));

  test("bad requests are refused with a reason", tasks(async (t) => {
    const r = routes(t);
    const task = await r.create({ title: "Real" });
    const refused = async (res: Promise<Response>, status: number, error?: string | RegExp) => {
      const got = await res;
      expect(got.status).toBe(status);
      const body = (await got.json()) as { error: string; code: string };
      expect(typeof body.code).toBe("string");
      if (error) expect(body.error).toMatch(error);
    };
    await refused(r.post("/", {}), 400, "A task needs a title.");
    await refused(r.post("/", { line: "   " }), 400, "A task needs a title.");
    await refused(r.post("/", { title: "x", nope: 1 }), 400, "Unknown field: nope.");
    await refused(r.post("/", "[1, 2]"), 400, "JSON object");
    await refused(r.post("/", "not json"), 400, "JSON object");
    await refused(r.patch(`/${task.id}`, { status: "finished" }), 400, /status/);
    await refused(r.patch(`/${task.id}`, { title: "" }), 400, "A task needs a title.");
    await refused(r.patch("/999", { title: "x" }), 404, "no such task");
    await refused(r.patch("/abc", { title: "x" }), 404);
    await refused(r.get("/0"), 404);
    await refused(r.get("/nothing/here"), 404);
    expect((await r.list()).tasks).toHaveLength(1);
  }));

  test("writes take JSON from a local origin only", tasks(async (t) => {
    const r = routes(t);
    const task = await r.create({ title: "Mine" });
    const attempts: Array<[string, string, unknown]> = [
      ["POST", "/", { title: "Theirs" }],
      ["PATCH", `/${task.id}`, { title: "Theirs" }],
      ["DELETE", `/${task.id}`, undefined],
      ["POST", `/${task.id}/restore`, undefined],
      ["POST", "/parse", { line: "x" }],
    ];
    for (const [method, path, body] of attempts) {
      // A form post, which a page on another site can send without a preflight.
      expect((await r.call(method, path, body, { "Content-Type": "text/plain" })).status).toBe(415);
      expect((await r.call(method, path, body, {})).status).toBe(415);
      expect((await r.call(method, path, body, { ...JSON_HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    }
    expect((await r.call("PATCH", `/${task.id}`, { title: "Still mine" }, { ...JSON_HEADERS, Origin: "http://localhost:8080" })).status).toBe(200);
    expect((await r.call("PATCH", `/${task.id}`, { notes: "ok" }, { ...JSON_HEADERS, Origin: "http://127.0.0.1:7337" })).status).toBe(200);
    const list = await r.list();
    expect(list.tasks.map((x) => x.title)).toEqual(["Still mine"]);
  }));

  test("a task by its number, however long ago it closed; deleted, purged and unknown numbers are 404", tasks(async (t) => {
    const r = routes(t);
    expect((await r.get("/number/1")).status).toBe(404);
    const { task: first } = await r.json<{ task: Task }>(r.post("/", { title: "Old work" }));
    const { task: second } = await r.json<{ task: Task }>(r.post("/", { title: "Kept" }));
    await r.patch(`/${first.id}`, { status: "done" });
    // Closed long ago: out of the list, still reachable by number.
    t.clock.now += 90 * 24 * HOUR;
    expect((await r.list("?status=all")).tasks.map((x) => x.number)).toEqual([second.number]);
    const byNumber = await r.get(`/number/${first.number}`);
    expect(byNumber.status).toBe(200);
    expect((await r.json<{ task: Task }>(byNumber)).task).toMatchObject({ id: first.id, number: first.number, title: "Old work", status: "done" });
    expect((await r.get("/number/99")).status).toBe(404);
    expect((await r.get("/number/0")).status).toBe(404);
    // Deleted: gone by number too, and so after the purge.
    await r.del(`/${second.id}`);
    expect((await r.get(`/number/${second.number}`)).status).toBe(404);
    t.clock.now += 8 * 24 * HOUR;
    r.service.store()?.purge(t.clock.now);
    expect((await r.get(`/number/${second.number}`)).status).toBe(404);
  }));

  test("priority by PATCH and quick add; comments: add, page, edit, delete, local origin only", tasks(async (t) => {
    const r = routes(t);
    const task = await r.create({ line: "fix the login page !urgent friday" });
    expect(task).toMatchObject({ title: "fix the login page", priority: "urgent", comments: 0, commentsAt: 0 });
    expect((await r.json<{ task: Task }>(r.patch(`/${task.id}`, { priority: "low" }))).task.priority).toBe("low");
    expect(await r.json(r.patch(`/${task.id}`, { priority: "asap" }))).toMatchObject({ code: "invalid" });

    const added: TaskComment[] = [];
    for (let i = 1; i <= 4; i++) {
      t.clock.now += HOUR;
      const res = await r.post(`/${task.id}/comments`, { body: `Note ${i}` });
      expect(res.status).toBe(200);
      added.push((await r.json<{ comment: TaskComment }>(res)).comment);
    }
    expect(added[0]).toMatchObject({ author: "user", body: "Note 1", editedAt: null });
    expect(await r.json<TaskCommentPage>(r.get(`/${task.id}/comments`))).toEqual({ comments: added, earlier: 0 });
    expect(await r.json<TaskCommentPage>(r.get(`/${task.id}/comments?limit=2`))).toEqual({ comments: added.slice(2), earlier: 2 });
    expect(await r.json<TaskCommentPage>(r.get(`/${task.id}/comments?limit=2&before=${added[2].id}`))).toEqual({ comments: added.slice(0, 2), earlier: 0 });
    expect((await r.get(`/${task.id}/comments?before=x`)).status).toBe(400);
    expect((await r.list()).tasks[0]).toMatchObject({ comments: 4, commentsAt: t.clock.now });

    const edited = await r.json<{ comment: TaskComment }>(r.patch(`/${task.id}/comments/${added[0].id}`, { body: "Note one" }));
    expect(edited.comment).toMatchObject({ body: "Note one", editedAt: t.clock.now });
    expect((await r.del(`/${task.id}/comments/${added[1].id}`)).status).toBe(200);
    expect((await r.del(`/${task.id}/comments/${added[1].id}`)).status).toBe(404);
    expect((await r.json<TaskCommentPage>(r.get(`/${task.id}/comments`))).comments.map((c) => c.body)).toEqual(["Note one", "Note 3", "Note 4"]);
    // An agent's comment: the user can delete it, not edit it.
    const marvins = r.service.addComment(task.id, "From Marvin", "agt_marvin");
    expect((await r.patch(`/${task.id}/comments/${marvins.id}`, { body: "x" })).status).toBe(409);
    expect((await r.del(`/${task.id}/comments/${marvins.id}`)).status).toBe(200);
    expect(await r.json(r.post(`/${task.id}/comments`, { body: "  " }))).toMatchObject({ error: "A comment needs some text." });
    expect((await r.post("/999/comments", { body: "x" })).status).toBe(404);
    // A comment of one task named through another isn't found.
    const other = await r.create({ title: "Other" });
    expect((await r.patch(`/${other.id}/comments/${added[0].id}`, { body: "x" })).status).toBe(404);

    for (const [method, path, body] of [["POST", `/${task.id}/comments`, { body: "x" }], ["PATCH", `/${task.id}/comments/${added[0].id}`, { body: "x" }], ["DELETE", `/${task.id}/comments/${added[0].id}`, undefined]] as const) {
      expect((await r.call(method, path, body, { "Content-Type": "text/plain" })).status).toBe(415);
      expect((await r.call(method, path, body, { ...JSON_HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    }
  }));

  test("search with comments=1 finds tasks by their comments, never by a deleted one, and says which comment", tasks(async (t) => {
    const r = routes(t);
    type Found = TaskListResponse & { commentMatches?: Array<{ taskId: number; commentId: number; author: string; line: string; at: number }> };
    const list = (query: string) => r.json<Found>(r.get(`/${query}`));
    const wire = await r.create({ title: "Pay the invoice" });
    const fence = await r.create({ title: "Paint the fence" });
    const plain = await r.create({ title: "Wire fee refund", notes: "ask the bank" });
    t.clock.now += HOUR;
    r.service.addComment(wire.id, "Checked with accounting.\nThe wire fee was charged twice", "agt_marvin");
    t.clock.now += HOUR;
    const newer = r.service.addComment(wire.id, "Wire went out on Friday");
    const gone = r.service.addComment(fence.id, "Use the wire brush first");
    r.service.removeComment(fence.id, gone.id);

    // Without the flag comments don't count, and the answer has no commentMatches.
    const off = await list("?q=wire");
    expect(off.tasks.map((x) => x.id)).toEqual([plain.id]);
    expect(off.commentMatches).toBeUndefined();

    // With it, the task found by a comment is in the list (in the list's order); the one matching by itself needs none.
    const on = await list("?q=wire&comments=1");
    expect(on.tasks.map((x) => x.id).sort()).toEqual([wire.id, plain.id].sort());
    // Both comments hold "wire": the newest wins the tie.
    expect(on.commentMatches).toEqual([{ taskId: wire.id, commentId: newer.id, author: "user", line: "Wire went out on Friday", at: newer.at }]);

    // Words split between the task and its comments; the comment holding most of what is missing is shown, at its line.
    const split = await list("?q=invoice%20charged%20twice&comments=1");
    expect(split.tasks.map((x) => x.id)).toEqual([wire.id]);
    expect(split.commentMatches).toEqual([expect.objectContaining({ taskId: wire.id, author: "agt_marvin", line: "The wire fee was charged twice" })]);

    // A word no comment and no task has finds nothing; LIKE's own characters are plain text.
    expect((await list("?q=invoice%20nowhere&comments=1")).tasks).toEqual([]);
    expect((await list("?q=50%25_off&comments=1")).tasks).toEqual([]);
    // Non-ASCII words are compared without SQL's help.
    r.service.addComment(fence.id, "Émile says the café paint is fine");
    expect((await list("?q=émile&comments=1")).commentMatches).toEqual([expect.objectContaining({ taskId: fence.id, line: "Émile says the café paint is fine" })]);

    // A deleted task isn't found by its comments either.
    await r.del(`/${wire.id}`);
    expect((await list("?q=friday&comments=1")).tasks).toEqual([]);
  }));

  test("events: changes and due reminders reach a listening tab, which then stops counting when it goes", tasks(async (t) => {
    const r = routes(t);
    const res = await r.get("/events");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const readUntil = async (text: string) => {
      const deadline = Date.now() + 3000;
      while (!seen.includes(text)) {
        if (Date.now() > deadline) throw new Error(`no "${text}" in: ${seen}`);
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
    };
    await readUntil(": listening");
    expect(r.service.listening).toBe(1);

    const task = await r.create({ title: "Call the bank", remindAt: t.clock.now + HOUR });
    await readUntil(`data: ${JSON.stringify({ type: "changed", ids: [task.id] })}\n\n`);

    t.clock.now += HOUR;
    r.service.scheduler.check();
    await readUntil('"type":"reminders"');
    const line = seen.split("\n").find((l) => l.includes('"type":"reminders"'))!;
    const event = JSON.parse(line.slice("data: ".length)) as { reminders: Array<{ task: Task; remindAt: number; late: boolean }> };
    expect(event.reminders).toHaveLength(1);
    expect(event.reminders[0]).toMatchObject({ remindAt: task.remindAt, late: false, task: { id: task.id, title: "Call the bank", remindedAt: t.clock.now } });
    // It went to the tab, so the operating system showed nothing.
    expect(t.notices).toEqual([]);

    await reader.cancel();
    const deadline = Date.now() + 3000;
    while (r.service.listening > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.service.listening).toBe(0);

    // With the tab gone, the next reminder is the server's to show.
    await r.create({ title: "Second", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR;
    r.service.scheduler.check();
    expect(t.notices).toEqual([{ title: "Reminder", body: "Second" }]);
  }));
});
