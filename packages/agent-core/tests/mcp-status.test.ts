/**
 * MCP connection states and the change events the web app follows (mcp/client.ts): a server still connecting is
 * reported as such, a server that goes away by itself becomes a failure, and every change is announced. Runs
 * tests/fixtures/mcp-status-run.ts in a process of its own with a temporary config dir, since mcp.json's path is
 * fixed at import. The servers are local stdio fixtures that reach nothing.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpAvailability } from "../src/tools/availability.js";

const fixture = join(import.meta.dir, "fixtures", "mcp-status-server.ts");

interface Snap { events: number; statuses: Array<{ name: string; connected: boolean; connecting: boolean; error: string | null; toolCount: number }> }

describe("MCP status", () => {
  test("connecting, connected, failed and disconnected are reported and announced", () => {
    const root = mkdtempSync(join(tmpdir(), "rye-mcp-status-"));
    try {
      const cfg = join(root, "config");
      const data = join(root, "data");
      mkdirSync(cfg, { recursive: true });
      mkdirSync(data, { recursive: true });
      const server = (env: Record<string, string>) => ({ command: "bun", args: [fixture], env });
      writeFileSync(join(cfg, "mcp.json"), JSON.stringify({
        mcpServers: {
          fast: server({}),
          slow: server({ MCP_STATUS_DELAY_MS: "1000" }),
          quits: server({ MCP_STATUS_EXIT_MS: "2500" }),
          broken: { command: join(root, "no-such-command") },
        },
      }));
      const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "mcp-status-run.ts")], {
        cwd: join(import.meta.dir, ".."),
        env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: process.env.TMPDIR ?? "", RYE_CONFIG_DIR: cfg, RYE_DATA_DIR: data, NODE_ENV: "test" },
        timeout: 30_000,
      });
      const out = proc.stdout.toString().trim().split("\n").at(-1) ?? "";
      if (!out.startsWith("{")) throw new Error(`run failed: ${proc.stderr.toString()}`);
      const r = JSON.parse(out) as Record<"during" | "after" | "gone" | "reloaded" | "shut", Snap>;
      const of = (snap: Snap, name: string) => snap.statuses.find((s) => s.name === name);

      // While the slow one starts, it is listed as connecting (it used to be missing from the list altogether).
      expect(of(r.during, "slow")).toMatchObject({ connected: false, connecting: true, error: null });
      expect(of(r.during, "fast")).toMatchObject({ connected: true, toolCount: 1 });
      expect(of(r.during, "broken")?.connected).toBe(false);
      expect(of(r.during, "broken")?.error).toBeTruthy();
      expect(r.during.events).toBeGreaterThan(0);

      expect(of(r.after, "slow")).toMatchObject({ connected: true, connecting: false });
      expect(r.after.events).toBeGreaterThan(r.during.events);

      // A server whose process exits is no longer reported as connected, and that is announced.
      expect(of(r.gone, "quits")).toMatchObject({ connected: false, error: "Disconnected" });
      expect(r.gone.events).toBeGreaterThan(r.after.events);

      // A reload connects it again; Rye's own closes on the way are not failures.
      expect(of(r.reloaded, "quits")).toMatchObject({ connected: true, error: null });
      expect(of(r.reloaded, "fast")).toMatchObject({ connected: true, error: null });
      expect(r.reloaded.events).toBeGreaterThan(r.gone.events);

      // Shutting down closes everything without recording a single "Disconnected".
      expect(r.shut.statuses.filter((s) => s.error === "Disconnected")).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  test("the Tools page says a connecting server is connecting", () => {
    const base = { name: "x", disabled: false, connected: false, toolCount: 0, problems: [] };
    expect(mcpAvailability({ ...base, connecting: true })).toEqual({ state: "partial", reason: "Connecting…" });
    expect(mcpAvailability({ ...base, error: "boom" }).state).toBe("off");
  });
});
