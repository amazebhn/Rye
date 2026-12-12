import chalk from "chalk";
import { ApiError, checkAgentHealth, type Health } from "./agent.js";
import { agentUrlWithSource, getEffectiveAgentUrl } from "./config.js";

/** Exit codes every command keeps to (docs/design/cli.md §8). */
export const EXIT = {
  ok: 0,
  error: 1,
  /** A chat is waiting on the user: a question or the tool-round pause (the session id is on stderr). */
  waiting: 2,
  noServer: 3,
} as const;

/** Prints JSON for scripts: one value, pretty when a person is reading. */
export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, process.stdout.isTTY ? 2 : 0)}\n`);
}

/** Loopback addresses: the only place Rye's API is meant to be reached from. */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  // 0.0.0.0 (a server's "every address") reaches this machine when connected to.
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

let remoteNoted = false;

/** One dim line when the address isn't this machine: the API has no authentication (cli.md §11.7). */
export function noteRemote(): void {
  if (remoteNoted) return;
  remoteNoted = true;
  const { url, source } = agentUrlWithSource();
  if (source === "default" || isLoopbackUrl(url)) return;
  process.stderr.write(chalk.dim(`${url} isn't on this machine: Rye's API has no authentication.\n`));
}

export function noServerMessage(): string {
  return (
    chalk.red(`✗ No Rye server at ${getEffectiveAgentUrl()}.`) +
    chalk.dim(" Start it with ") +
    chalk.cyan("bun run dev") +
    chalk.dim(" (or ") +
    chalk.cyan("just dev-agent") +
    chalk.dim("), or point the CLI elsewhere with --url or RYE_AGENT_URL.")
  );
}

/** The server's health, or exit 3 with the reason. */
export async function requireServer(): Promise<Health> {
  noteRemote();
  const health = await checkAgentHealth();
  if (!health) {
    console.error(noServerMessage());
    process.exit(EXIT.noServer);
  }
  return health;
}

/** Ends a command on an error: the server's words when it gave some, exit 1 (or 3 when nothing answered). */
export function fail(err: unknown): never {
  if (err instanceof ApiError) {
    console.error(chalk.red(`✗ ${err.message}`));
    process.exit(EXIT.error);
  }
  const message = err instanceof Error ? err.message : String(err);
  // fetch's own failure: nothing is listening there.
  if (/Unable to connect|ECONNREFUSED|fetch failed|ConnectionRefused/i.test(message)) {
    console.error(noServerMessage());
    process.exit(EXIT.noServer);
  }
  console.error(chalk.red(`✗ ${message}`));
  process.exit(EXIT.error);
}

/** Runs a command's body, turning a thrown error into its message and exit code. */
export function action<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    noteRemote();
    try {
      await fn(...args);
    } catch (err) {
      fail(err);
    }
  };
}

/** "3 min ago", "yesterday", "Dec 2": how long ago something changed. */
export function ago(epochMs: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - epochMs) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  if (d < 7) return `${d} days ago`;
  return new Date(epochMs).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d > 300 ? { year: "numeric" } : {}) });
}

/** Reads all of stdin (for `-` in place of a file). */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
