/**
 * The `/boards/` routes (docs/design/board.md §9). Mounted at `/boards/` in server.ts.
 *
 *   GET    /boards/                        every board, newest first (empty until the first board; nothing is created)
 *   POST   /boards/                        {title?}: a board and its docked chat
 *   GET    /boards/:id                     the board: cards, links, version and revision
 *   PATCH  /boards/:id                     {title}
 *   DELETE /boards/:id                     deleted for a week (its chat stays, as a plain chat)
 *   POST   /boards/:id/restore             undo a delete (the chat is docked again)
 *   POST   /boards/:id/folder              {folder_id: string | null}: file the board in a chat folder, or unfile it
 *   POST   /boards/:id/chat                a new docked chat for a board whose chat was deleted
 *   POST   /boards/:id/ops                 {ops: [...], group?}: add, update, remove, link, unlink, as one undoable group
 *                                         (`group`: join an editing session's group, BoardsService.apply)
 *   POST   /boards/:id/move                {moves: [{card, x, y, w?, h?, pinned?}]}: the user's drag or resize
 *   POST   /boards/:id/pin                 {resultId, sessionId, chatId?, messageIndex?} or {card: {...}}: pin from a chat
 *   POST   /boards/:id/undo                {group?}: the user's latest change, or that group (an agent's call)
 *   GET    /boards/:id/history             the groups, newest first
 *   GET    /boards/:id/events              SSE: {type: changed | deleted | ping}
 *
 * Every write is JSON from a local origin only (`refuseForeignWrite`); DELETE, which has no body, checks the origin.
 * Errors are `{error, code}`.
 */

import { Hono, type Context } from "hono";
import { stream as honoStream } from "hono/streaming";
import { refuseForeignWrite } from "../code/routes.js";
import { BoardError, type BoardEvent, type BoardOp, type BoardsService } from "./service.js";

function fail(c: Context, err: unknown): Response {
  if (err instanceof BoardError) return c.json({ error: err.message, code: err.code }, err.status);
  console.error(`[${new Date().toISOString()}] [boards] ${c.req.method} ${c.req.path} failed:`, err);
  return c.json({ error: err instanceof Error ? err.message : String(err), code: "failed" }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => undefined);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new BoardError("The body must be a JSON object.");
  return body as Record<string, unknown>;
}

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const HEARTBEAT_MS = 10_000;

export interface BoardRoutesDeps {
  /** A pin from a chat: the stored result's rows and where it came from. */
  pinSource?: (resultId: string, sessionId: string) => { chatId?: string; chatTitle?: string } | null;
  /** Whether a chat folder exists (`POST /boards/:id/folder`). Without it no folder can be set, only cleared. */
  folderExists?: (folderId: string) => boolean;
}

export function boardRoutes(service: () => BoardsService, deps: BoardRoutesDeps = {}): Hono {
  const r = new Hono();
  const write = (handler: (c: Context, body: Record<string, unknown>) => unknown) => async (c: Context) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      const body = await jsonBody(c);
      return c.json(await handler(c, body));
    } catch (err) {
      return fail(c, err);
    }
  };
  const read = (handler: (c: Context) => unknown) => (c: Context) => {
    try {
      return c.json(handler(c) as object);
    } catch (err) {
      return fail(c, err);
    }
  };

  r.get("/", read(() => ({ boards: service().list() })));
  r.post("/", write((_c, body) => service().create(body)));
  r.get("/:id", read((c) => service().get(c.req.param("id")!)));
  r.patch("/:id", write((c, body) => service().rename(c.req.param("id")!, body)));
  r.delete("/:id", (c) => {
    const origin = c.req.header("origin");
    if (origin && !LOCAL_ORIGIN.test(origin)) return c.json({ error: "Refused: not from this machine.", code: "forbidden" }, 403);
    try {
      return c.json(service().remove(c.req.param("id")!));
    } catch (err) {
      return fail(c, err);
    }
  });
  r.post("/:id/restore", write((c) => service().restore(c.req.param("id")!)));
  r.post("/:id/folder", write((c, body) => service().setFolder(c.req.param("id")!, body.folder_id, deps.folderExists ?? (() => false))));
  r.post("/:id/chat", write((c) => service().startChat(c.req.param("id")!)));
  r.post(
    "/:id/ops",
    write((c, body) => {
      if (!Array.isArray(body.ops)) throw new BoardError("Give ops: a list of operations.");
      // `group`: an editing session's earlier save (a sticky note typed in place), joined while it is still the
      // user's latest change; the answer's `group` says which group this save went into.
      const res = service().apply(c.req.param("id")!, body.ops as BoardOp[], { actor: "user", ...(typeof body.group === "string" ? { continueGroup: body.group } : {}) });
      return { group: res.group, added: res.added, moved: res.moved, version: res.version, revision: res.revision, lines: res.lines };
    }),
  );
  r.post(
    "/:id/move",
    write((c, body) => {
      if (!Array.isArray(body.moves)) throw new BoardError("Give moves: the cards and where they go.");
      const res = service().move(c.req.param("id")!, body.moves as Array<{ card: number; x: number; y: number }>);
      return { group: res.group, moved: res.moved, version: res.version };
    }),
  );
  r.post(
    "/:id/pin",
    write((c, body) => {
      const id = c.req.param("id")!;
      const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
      const messageIndex = typeof body.messageIndex === "number" ? body.messageIndex : undefined;
      let op: BoardOp;
      if (typeof body.resultId === "string") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) throw new BoardError("Give the chat's sessionId with resultId.");
        const where = deps.pinSource?.(body.resultId, sessionId) ?? {};
        op = { op: "add", kind: "result", title: typeof body.title === "string" ? body.title : "", resultId: body.resultId, source: { via: "pin", ...(chatId ?? where.chatId ? { chatId: chatId ?? where.chatId } : {}), ...(where.chatTitle ? { chatTitle: where.chatTitle } : {}), ...(messageIndex !== undefined ? { messageIndex } : {}) } };
        const res = service().apply(id, [op], { actor: "user", sessionId, summary: "Pinned a result" });
        return { group: res.group, added: res.added, version: res.version };
      }
      const card = body.card as Record<string, unknown> | undefined;
      if (!card || typeof card !== "object") throw new BoardError("Give resultId or card.");
      op = {
        op: "add",
        kind: card.kind as "note",
        title: String(card.title ?? ""),
        ...(typeof card.body === "string" ? { body: card.body } : {}),
        ...(card.data && typeof card.data === "object" ? { data: card.data as object } : {}),
        source: { via: "pin", ...(chatId ? { chatId } : {}), ...(typeof body.chatTitle === "string" ? { chatTitle: body.chatTitle.slice(0, 200) } : {}), ...(messageIndex !== undefined ? { messageIndex } : {}) },
      };
      const res = service().apply(id, [op], { actor: "user", summary: "Pinned from a chat" });
      return { group: res.group, added: res.added, version: res.version };
    }),
  );
  r.post("/:id/undo", write((c, body) => service().undo(c.req.param("id")!, typeof body.group === "string" ? { group: body.group } : { actor: "user" })));
  r.get("/:id/history", read((c) => ({ history: service().history(c.req.param("id")!, Number(c.req.query("limit") ?? 30) || 30) })));

  r.get("/:id/events", (c) => {
    const id = c.req.param("id")!;
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return honoStream(c, async (stream) => {
      const queue: BoardEvent[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      let unsubscribe = () => {};
      const stop = () => {
        open = false;
        unsubscribe();
        wake?.();
      };
      unsubscribe = service().subscribe(id, (event) => {
        queue.push(event);
        wake?.();
      });
      stream.onAbort(stop);
      const heartbeat = setInterval(() => {
        void stream.write(`data: ${JSON.stringify({ type: "ping" } satisfies BoardEvent)}\n\n`).catch(stop);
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

  return r;
}
