/**
 * The `/bites/` routes (docs/design/bites.md §7.2, phase 1). Mounted at `/bites/` in server.ts.
 *
 *   GET    /bites/?env=                 the bites, each lookup's availability in that environment, the
 *                                       definitions version, and the environment's connections (names only)
 *   POST   /bites/                      create one; the whole bite is refused with the first reason
 *   PATCH  /bites/:id                   change one (a partial body changes only what it names)
 *   DELETE /bites/:id                   delete one
 *   POST   /bites/test                  {recognizer, samples}: which samples match and which ordinary strings
 *                                       would. No database
 *   POST   /bites/:id/lookups/try       {lookup, value, env, recognizer?}: the editor's Try (id "new" for an
 *                                       unsaved bite). The lookup path, never cached
 *   POST   /bites/lookup                {bite, value, env, lookup?} → BiteLookupResult or {error, code}
 *   GET    /bites/catalog?q=&connection= tables and columns from the knowledge map's catalog (names and types only;
 *                                       never builds it), or {available: false, reason}
 *
 * - **Local-origin guard.** Every route with a body takes only JSON and, when the browser names an origin, a local
 *   one (`refuseForeignWrite`), lookups included: a lookup reads the user's data, and Rye's API is unauthenticated
 *   on localhost, so another site must not be able to make the browser run one.
 * - **Off until used.** Until the first bite is saved, reads answer empty and no `bites.db` exists.
 * - Errors are `{error, code}`. Values are never logged (bites/lookup.ts).
 */

import { Hono, type Context } from "hono";
import { refuseForeignWrite } from "../code/routes.js";
import { BiteError, envKeyOf, type BitesService } from "./service.js";
import type { LookupOutcome } from "./lookup.js";

function fail(c: Context, err: unknown): Response {
  if (err instanceof BiteError) return c.json({ error: err.message, code: err.code }, err.status);
  console.error(`[${new Date().toISOString()}] [bites] ${c.req.method} ${c.req.path} failed:`, err instanceof Error ? err.message : String(err));
  return c.json({ error: err instanceof Error ? err.message : String(err), code: "failed" }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => undefined);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new BiteError("The body must be a JSON object.");
  return body as Record<string, unknown>;
}

function biteId(c: Context): number {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) throw new BiteError("There is no such bite.", 404, "not_found");
  return id;
}

/**
 * A lookup's answer, or the error. The request stops waiting when the browser goes away (the card closed); the query
 * itself ends at its own timeout, and a second request for the same thing still gets its answer.
 */
async function answer(c: Context, outcome: Promise<LookupOutcome>): Promise<Response> {
  const signal = c.req.raw.signal;
  const gone = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const done = await Promise.race([outcome, gone]);
  if (done === null) return c.json({ error: "Cancelled.", code: "cancelled" }, 499 as 400);
  return done.ok ? c.json(done.result) : c.json(done.error, done.status);
}

export function bitesRoutes(service: () => BitesService): Hono {
  const r = new Hono();

  r.get("/", (c) => {
    try {
      return c.json(service().list(envKeyOf(c.req.query("env"))));
    } catch (err) {
      return fail(c, err);
    }
  });

  // The editor's column picker: the knowledge map's catalog as it is (never built from here), names and types only.
  r.get("/catalog", (c) => {
    try {
      return c.json(service().catalog(c.req.query("q") ?? "", c.req.query("connection") || undefined));
    } catch (err) {
      return fail(c, err);
    }
  });

  r.post("/", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return c.json(service().create(await jsonBody(c)), 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  r.post("/test", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return c.json(service().test(await jsonBody(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  r.post("/lookup", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return await answer(c, service().lookup(await jsonBody(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  r.post("/:id/lookups/try", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      const id = c.req.param("id");
      if (id !== "new") biteId(c);
      return await answer(c, service().tryLookup(id, await jsonBody(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  r.patch("/:id", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    try {
      return c.json(service().update(biteId(c), await jsonBody(c)));
    } catch (err) {
      return fail(c, err);
    }
  });

  r.delete("/:id", (c) => {
    // No body to check, but still only from a local page when the browser names one.
    const origin = c.req.header("origin");
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return c.json({ error: "Not allowed from this origin.", code: "invalid" }, 403);
    try {
      service().remove(biteId(c));
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  return r;
}
