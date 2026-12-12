import Conf from "conf";
import { DEFAULT_AGENT_URL } from "@rye/shared";
import { parse as parseToml } from "smol-toml";
import { join } from "node:path";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";

/**
 * Where the CLI finds the Rye server. The CLI keeps one setting of its own (`agentUrl`, in a small `conf` store);
 * everything else about Rye (models, providers, environments, databases) is the server's, in config.toml, and
 * `rye config show` reads it from the running server rather than guessing.
 */

type ConfigSchema = {
  agentUrl?: string;
  /** Written by CLI versions before 0.2; ignored now (the server decides its provider). */
  llmProvider?: string;
};

let _conf: Conf<ConfigSchema> | null = null;

export const RYE_CONFIG_DIR = process.env.RYE_CONFIG_DIR ?? join(homedir(), ".config", "rye");
export const RYE_CONFIG_FILE = join(RYE_CONFIG_DIR, "config.toml");

/** Set by the global `--url` flag (index.ts) before any command runs. */
let urlFlag: string | undefined;
export function setUrlFlag(url: string | undefined): void {
  urlFlag = url?.trim() || undefined;
}

type RyeTomlConfig = { host?: unknown; port?: unknown };

function loadRyeToml(): RyeTomlConfig {
  try {
    return parseToml(readFileSync(RYE_CONFIG_FILE, "utf8")) as RyeTomlConfig;
  } catch {
    return {};
  }
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** The server's own host and port, as it reads them (RYE_HOST / RYE_PORT, else config.toml's `host` / `port`). */
function urlFromRyeConfig(): string | undefined {
  const raw = loadRyeToml();
  const host = process.env.RYE_HOST ?? (typeof raw.host === "string" ? raw.host : undefined);
  const port = parseNumber(process.env.RYE_PORT) ?? (typeof raw.port === "number" ? raw.port : undefined);
  if (host === undefined && port === undefined) return undefined;
  // A server listening on every interface is reached on this machine's loopback.
  const reach = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${reach.includes(":") ? `[${reach}]` : reach}:${port ?? 7337}`;
}

/**
 * The CLI's own settings file. `RYE_CLI_CONFIG_DIR` puts it in another folder (tests and checks use a temp dir, so a
 * run never touches the user's preferences); otherwise it is `conf`'s usual place for "rye".
 */
export function getConfig(): Conf<ConfigSchema> {
  if (!_conf) {
    const cwd = process.env.RYE_CLI_CONFIG_DIR;
    _conf = new Conf<ConfigSchema>(cwd ? { projectName: "rye", cwd } : { projectName: "rye" });
  }
  return _conf;
}

export type UrlSource = "--url" | "RYE_AGENT_URL" | "rye config set" | "config.toml / RYE_HOST / RYE_PORT" | "default";

/** The server's address and where it came from: `--url`, then `RYE_AGENT_URL`, then `rye config set agentUrl`, then the server's own host and port, then the default. */
export function agentUrlWithSource(): { url: string; source: UrlSource } {
  const clean = (u: string) => u.replace(/\/+$/, "");
  if (urlFlag) return { url: clean(urlFlag), source: "--url" };
  if (process.env.RYE_AGENT_URL) return { url: clean(process.env.RYE_AGENT_URL), source: "RYE_AGENT_URL" };
  const saved = getConfig().get("agentUrl");
  if (saved) return { url: clean(saved), source: "rye config set" };
  const fromToml = urlFromRyeConfig();
  if (fromToml) return { url: fromToml, source: "config.toml / RYE_HOST / RYE_PORT" };
  return { url: DEFAULT_AGENT_URL, source: "default" };
}

export function getEffectiveAgentUrl(): string {
  return agentUrlWithSource().url;
}
