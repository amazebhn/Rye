/**
 * How much disk a session directory takes, for Settings → Code (`GET /code/sessions?disk=1`).
 *
 * `du -sk` reads sizes only (no file contents) and is much faster than walking a clone with its
 * dependencies in JavaScript. A failure, a missing directory or a slow walk (over `DU_TIMEOUT_MS`)
 * gives `null`: the page then says the size isn't known rather than showing a wrong number.
 */

import { existsSync } from "node:fs";

const DU_TIMEOUT_MS = 10_000;

export type DiskUsage = (dir: string) => Promise<number | null>;

export const duDiskUsage: DiskUsage = async (dir) => {
  if (!dir || !existsSync(dir)) return null;
  try {
    const proc = Bun.spawn(["du", "-sk", dir], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), DU_TIMEOUT_MS);
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    clearTimeout(timer);
    // du exits 1 when it couldn't read some entries but still prints a total; use it.
    const kb = Number.parseInt(out.trim().split(/\s+/)[0] ?? "", 10);
    if (!Number.isFinite(kb) || (code !== 0 && code !== 1)) return null;
    return kb * 1024;
  } catch {
    return null;
  }
};

/** Sizes are measured at most once a minute per directory: the page reads them on every focus. */
export function cachedDiskUsage(measure: DiskUsage, now: () => number = Date.now, ttlMs = 60_000): DiskUsage {
  const cache = new Map<string, { at: number; bytes: Promise<number | null> }>();
  return (dir) => {
    const hit = cache.get(dir);
    if (hit && now() - hit.at < ttlMs) return hit.bytes;
    const bytes = measure(dir);
    cache.set(dir, { at: now(), bytes });
    return bytes;
  };
}
