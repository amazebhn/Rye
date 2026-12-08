/**
 * The `/notes/` routes (docs/design/notes.md §8). Mounted at `/notes/` in server.ts.
 *
 *   GET    /notes/tree                 folders, notes (title, mtime, tag count), attachments, tags
 *   GET    /notes/file?path=           content, hash, front matter, outline
 *   PUT    /notes/file                 {path, content, baseHash}: save; 409 {content, hash} when the base is stale
 *   POST   /notes/file                 {path, content?}: create; 409 if something is there
 *   DELETE /notes/file?path=           to `.trash/` in the vault
 *   POST   /notes/move                 {from, to}: rename or move (links aren't rewritten yet)
 *   POST   /notes/folder               {path}: a new, empty folder
 *   GET    /notes/search?q=            titles, names, aliases, headings, tags and text, with excerpts
 *   GET    /notes/links?path=          outgoing links, backlinks, unlinked mentions
 *   GET    /notes/outline?path=        a note's headings (the editor's `[[Note#` suggestions)
 *   GET    /notes/events               SSE: {type: added | changed | removed | moved, path…}
 *   GET    /notes/attachment?path=     a file in the vault that isn't a note
 *
 * - **Local-origin guard.** These are files on the user's disk, so every route that changes one
 *   takes only JSON and, when the browser names an origin, a local one (`refuseForeignWrite`, the
 *   rule the MCP and code routes use): another site can't send JSON without a preflight CORS refuses.
 * - **Off until used.** With no vault folder yet, reads answer an empty vault and nothing is created
 *   (`NotesService`). The first note written makes the folder and the index.
 * - Errors are `{error, code}`; a save against a stale base is 409 with `code: "conflict"` and the
 *   note as it is on disk now.
 */

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { Hono, type Context } from "hono";
import { stream as honoStream } from "hono/streaming";
import { isNotePath, type NoteConflict, type NotesEvent } from "@rye/shared";
import { refuseForeignWrite } from "../code/routes.js";
import { NoteError, type NotesService } from "./service.js";

/** What an attachment is served as. Anything else is offered as a download. */
const ATTACHMENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
};

function fail(c: Context, err: unknown): Response {
  if (err instanceof NoteError) {
    if (err.code === "conflict" && err.current) {
      return c.json({ error: err.message, code: "conflict", content: err.current.content, hash: err.current.hash } satisfies NoteConflict, 409);
    }
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  console.error(`[${new Date().toISOString()}] [notes] ${c.req.method} ${c.req.path} failed:`, err);
  return c.json({ error: err instanceof Error ? err.message : String(err), code: "failed" }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => undefined);
  if (body === undefined) return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new NoteError("The body must be a JSON object.", 400, "invalid");
  return body as Record<string, unknown>;
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== "string") throw new NoteError(`${name} must be text.`, 400, "invalid");
  return value;
};

export function notesRoutes(service: () => NotesService): Hono {
  const r = new Hono();

  const read = (handler: (c: Context, notes: NotesService) => unknown) => (c: Context) => {
    try {
      return c.json(handler(c, service()) as object);
    } catch (err) {
      return fail(c, err);
    }
  };
  const write = (handler: (c: Context, notes: NotesService, body: Record<string, unknown>) => unknown) => async (c: Context) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return c.json(handler(c, service(), await jsonBody(c)) as object);
    } catch (err) {
      return fail(c, err);
    }
  };

  r.get("/tree", read((_c, notes) => notes.tree()));
  r.get("/file", read((c, notes) => notes.read(c.req.query("path"))));
  r.get("/outline", read((c, notes) => ({ outline: notes.outline(c.req.query("path")) })));
  r.get("/links", read((c, notes) => notes.links(c.req.query("path"))));
  r.get("/search", read((c, notes) => {
    const limit = Number(c.req.query("limit"));
    return { hits: notes.search(c.req.query("q") ?? "", Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : undefined) };
  }));

  r.put("/file", write((_c, notes, body) => notes.save(body.path, text(body.content, "content"), text(body.baseHash, "baseHash"))));
  r.post("/file", write((_c, notes, body) => notes.create(body.path, body.content === undefined ? "" : text(body.content, "content"))));
  r.delete("/file", write((c, notes, body) => notes.remove(c.req.query("path") ?? body.path)));
  r.post("/move", write((_c, notes, body) => notes.move(body.from, body.to)));
  r.post("/folder", write((_c, notes, body) => ({ path: notes.createFolder(body.path) })));

  r.get("/attachment", (c) => {
    try {
      const found = service().attachment(c.req.query("path"));
      // Notes are read through /file; served here they would be a page of the app's own origin.
      if (isNotePath(found.path)) throw new NoteError("Notes are read with /notes/file.", 400, "invalid");
      const type = ATTACHMENT_TYPES[extname(found.path).toLowerCase()];
      const name = encodeURIComponent(found.path.slice(found.path.lastIndexOf("/") + 1));
      return c.body(readFileSync(found.real), 200, {
        "Content-Type": type ?? "application/octet-stream",
        "Content-Disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
        // The policy chat attachments are served with: nothing here may run script (an SVG, above all).
        // PDFs are left to the browser's own viewer, which won't render under a sandbox.
        ...(type === "application/pdf" ? {} : { "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" }),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-cache",
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  // Changes to the vault, from Rye or from outside it, as they are noticed. The stream stays open;
  // a comment every 15 s keeps it past idle timeouts.
  r.get("/events", (c) => {
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return honoStream(c, async (stream) => {
      const queue: NotesEvent[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      const stop = () => {
        open = false;
        wake?.();
      };
      const unsubscribe = service().subscribe((event) => {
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
        unsubscribe();
      }
    });
  });

  r.notFound((c) => c.json({ error: "Not found.", code: "not_found" }, 404));
  return r;
}
