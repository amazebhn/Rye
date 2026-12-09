/**
 * PII mode's HTTP routes, mounted at `/pii/`.
 *
 *   GET  /pii/                      settings, the environments they apply to, the vault's state, the classified columns
 *   PUT  /pii/settings              change settings (the fields given; a bad value is refused with the reason)
 *   GET  /pii/chat/:sessionId       one chat's switch as it stands (?env=<key>: its environment, for the default)
 *   PUT  /pii/chat/:sessionId       set a chat's switch: {enabled: true | false | null} (null: follow the environment)
 *   POST /pii/scan                  chats from before PII mode: which chats in PII mode hold values in clear text
 *                                   (`PiiScanReport`; reads only, writes nothing)
 *   POST /pii/protect               masks what the scan finds, in the background (`PiiProtectStatus`, 202; 409 while one is going)
 *   GET  /pii/protect               where that stands, or how the last one ended
 *
 * Every write takes JSON from a local origin only (`refuseForeignWrite`): these settings decide
 * what leaves the machine; the scan is refused the same way, since it reads every chat. Nothing
 * here ever returns a value from the vault or a value found in text: counts, types, ids, titles.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { refuseForeignWrite } from "../code/routes.js";
import { getSettings } from "../config.js";
import { PiiMigrationError, type PiiMigration } from "./migrate.js";
import { PiiSettingsError } from "./settings.js";
import type { PiiService } from "./service.js";

export interface PiiRouteDeps {
  service: () => PiiService | null;
  /** Scanning and protecting chats from before PII mode (pii/migrate.ts). */
  migration?: () => PiiMigration | null;
  /** Database connections by environment key, for the column settings. Names only. */
  connections?: (envKey: string) => string[];
  /** MCP servers configured, for the tool policies. Names only. */
  mcpServers?: () => string[];
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function piiRoutes(deps: PiiRouteDeps): Hono {
  const r = new Hono();

  const overview = (service: PiiService) => {
    const base = getSettings();
    const environments = [{ key: "default", name: "Default" }, ...Object.entries(base.environments).map(([key, env]) => ({ key, name: env.name ?? key }))];
    return {
      settings: service.settings(),
      environments: environments.map((e) => ({ ...e, connections: deps.connections?.(e.key) ?? [] })),
      vault: service.status(),
      columns: service.columnList(),
      mcpServers: deps.mcpServers?.() ?? [],
    };
  };

  const off = (c: Context) => c.json({ error: "PII mode is not available in this process.", code: "unavailable" }, 503);

  r.get("/", (c) => {
    const service = deps.service();
    return service ? c.json(overview(service)) : off(c);
  });

  r.put("/settings", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const service = deps.service();
    if (!service) return off(c);
    const body = await c.req.json<unknown>().catch(() => null);
    try {
      service.updateSettings(body);
    } catch (err) {
      if (err instanceof PiiSettingsError) return c.json({ error: err.message, code: "invalid" }, 400);
      throw err;
    }
    return c.json(overview(service));
  });

  r.get("/chat/:sessionId", (c) => {
    const service = deps.service();
    if (!service) return off(c);
    const sessionId = c.req.param("sessionId");
    if (!SESSION_ID_RE.test(sessionId)) return c.json({ error: "Invalid session id", code: "invalid" }, 400);
    return c.json(service.chatState(sessionId, c.req.query("env") ?? null));
  });

  r.put("/chat/:sessionId", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const service = deps.service();
    if (!service) return off(c);
    const sessionId = c.req.param("sessionId");
    if (!SESSION_ID_RE.test(sessionId)) return c.json({ error: "Invalid session id", code: "invalid" }, 400);
    const body = (await c.req.json<unknown>().catch(() => null)) as { enabled?: unknown; env?: unknown } | null;
    const enabled = body?.enabled;
    if (enabled !== true && enabled !== false && enabled !== null) return c.json({ error: "enabled must be true, false or null", code: "invalid" }, 400);
    try {
      service.setChat(sessionId, enabled);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err), code: "vault" }, 500);
    }
    return c.json(service.chatState(sessionId, typeof body?.env === "string" ? body.env : null));
  });

  const refusal = (c: Context, err: unknown) => {
    if (!(err instanceof PiiMigrationError)) throw err;
    const status = err.code === "busy" ? 409 : err.code === "unavailable" ? 503 : 500;
    return c.json({ error: err.message, code: err.code }, status);
  };

  r.post("/scan", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const migration = deps.migration?.();
    if (!deps.service() || !migration) return off(c);
    try {
      return c.json(await migration.scan());
    } catch (err) {
      return refusal(c, err);
    }
  });

  r.post("/protect", (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const migration = deps.migration?.();
    if (!deps.service() || !migration) return off(c);
    try {
      return c.json(migration.startProtect(), 202);
    } catch (err) {
      return refusal(c, err);
    }
  });

  r.get("/protect", (c) => {
    const migration = deps.migration?.();
    if (!deps.service() || !migration) return off(c);
    return c.json(migration.status());
  });

  return r;
}
