/**
 * GitHub Copilot auth — reads the local OAuth token stored by VS Code,
 * exchanges it for an ephemeral Bearer token, and caches until expiry.
 *
 * No API key required: uses the token installed by your existing Copilot
 * subscription (same method as CopilotChat.nvim / copilot_api_wrapper).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// OAuth token discovery
// ---------------------------------------------------------------------------

/** Where VS Code's and copilot.vim's Copilot sign-in files are: `$XDG_CONFIG_HOME/github-copilot`, else `~/.config/github-copilot`. */
export function copilotConfigDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "github-copilot");
  return join(home, ".config", "github-copilot");
}

/** One Copilot sign-in found in those files: its OAuth token, and who it is when the file says (hosts.json and apps.json do). */
export interface CopilotSignInEntry {
  token: string;
  /** The GitHub login the file names (`user`), when it does. */
  login?: string;
  /** "github.com", or an Enterprise host. */
  host: string;
  file: "oauth.json" | "hosts.json" | "apps.json";
}

const stringField = (o: Record<string, unknown>, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
};

/**
 * Every Copilot sign-in in those files, in the order the token exchange tries them. Formats:
 * - `oauth.json` (newer VS Code): `{ "https://github.com/login/oauth": [{ accessToken, … }] }`; no login is known to be
 *   in it, so `user`/`login` are read only if present.
 * - `hosts.json` (copilot.vim) and `apps.json` (newer copilot.vim, Neovim plugins): `{ "<host>[:<app id>]": { user, oauth_token, … } }`.
 */
export function* copilotSignIns(dir: string = copilotConfigDir(), read: (path: string) => string = (p) => readFileSync(p, "utf-8")): Generator<CopilotSignInEntry> {
  try {
    const data = JSON.parse(read(join(dir, "oauth.json"))) as Record<string, unknown>;
    for (const [key, entries] of Object.entries(data)) {
      if (!Array.isArray(entries)) continue;
      let host = "github.com";
      try {
        host = new URL(key).host || host;
      } catch {
        // not a URL key: github.com
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const tok = e["accessToken"];
        const login = stringField(e, "user", "login");
        if (typeof tok === "string" && tok) yield { token: tok, host, file: "oauth.json", ...(login ? { login } : {}) };
      }
    }
  } catch {
    // file missing or unreadable — fall through to legacy locations
  }

  for (const file of ["hosts.json", "apps.json"] as const) {
    try {
      const data = JSON.parse(read(join(dir, file))) as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (!key.includes("github") || typeof value !== "object" || value === null) continue;
        const v = value as Record<string, unknown>;
        if (typeof v.oauth_token !== "string") continue;
        const login = stringField(v, "user", "login");
        yield { token: v.oauth_token, host: key.split(":")[0] || "github.com", file, ...(login ? { login } : {}) };
      }
    } catch {
      // try next file
    }
  }
}

function* candidateTokens(): Generator<string> {
  for (const entry of copilotSignIns()) yield entry.token;
}

/**
 * Whether a Copilot sign-in from VS Code or copilot.vim is on this computer: its files are read, nothing is exchanged
 * or sent (setup's check, setup/checks.ts). Whether it still works is only known when a model is asked.
 */
export function hasCopilotSignIn(): boolean {
  return !candidateTokens().next().done;
}

// ---------------------------------------------------------------------------
// Token exchange + cache
// ---------------------------------------------------------------------------

interface CachedToken {
  bearer: string;
  expiresAt: number; // unix seconds
}

/**
 * The exchanged bearer lives only here, in this process's memory. It is never written to `process.env`:
 * `COPILOT_GITHUB_TOKEN` there is the user's own GitHub token, which `copilotEnv()` (harness/env.ts) hands to
 * the Copilot CLI of code sessions, and a short-lived bearer in its place broke them once it expired. Every
 * model call is given the bearer as its `apiKey` (`apiKeyFor` in llm-provider.ts), so pi-ai never needs the
 * variable (its Models API reads only the request's key; only its old `stream()`/`complete()` read the env).
 */
let cache: CachedToken | null = null;

/** Tests only: replaces the token exchange (reading the OAuth token and asking GitHub), so nothing is contacted. */
type TokenExchange = () => Promise<CachedToken>;
let exchangeForTests: TokenExchange | null = null;

/** Tests only: answer the exchange with `exchange` (null restores the real one). Drops the cached bearer. */
export function setCopilotTokenExchangeForTests(exchange: TokenExchange | null): void {
  exchangeForTests = exchange;
  cache = null;
}

/**
 * Drop the cached bearer so the next getCopilotBearerToken() re-exchanges.
 * Call this when the Copilot API rejects the current bearer (401/403) — the
 * upstream OAuth session may have been rotated by VS Code mid-process, which
 * invalidates a previously-issued bearer before its stated expiry.
 */
export function invalidateCopilotToken(): void {
  cache = null;
}

/** Returns a fresh (or cached) ephemeral Bearer token for api.githubcopilot.com */
export async function getCopilotBearerToken(forceRefresh = false): Promise<string> {
  const nowSec = Date.now() / 1000;
  if (!forceRefresh && cache && cache.expiresAt > nowSec + 60) {
    return cache.bearer;
  }
  cache = null;

  if (exchangeForTests) {
    cache = await exchangeForTests();
    return cache.bearer;
  }

  const tried: string[] = [];
  let lastErr = "";
  for (const oauth of candidateTokens()) {
    tried.push(`${oauth.slice(0, 8)}…`);
    const resp = await fetch(
      "https://api.github.com/copilot_internal/v2/token",
      {
        headers: {
          Authorization: `Token ${oauth}`,
          "User-Agent": "rye-agent/1.0",
        },
      }
    );
    if (resp.ok) {
      const body = (await resp.json()) as { token: string; expires_at: number };
      cache = { bearer: body.token, expiresAt: body.expires_at };
      return body.token;
    }
    lastErr = `${resp.status}: ${await resp.text()}`;
  }

  if (tried.length === 0) {
    throw new Error(
      "GitHub Copilot OAuth token not found.\n" +
        `Checked: ${copilotConfigDir()}/{oauth,hosts,apps}.json\n` +
        "Make sure you have an active Copilot subscription and VS Code (or GitHub CLI) has authenticated."
    );
  }
  throw new Error(
    `Failed to exchange any Copilot OAuth token (tried ${tried.length}: ${tried.join(", ")}). Last error: ${lastErr}`
  );
}

/** Extra headers that Copilot's endpoint requires / recommends */
export function copilotHeaders(bearerToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${bearerToken}`,
    "Copilot-Integration-Id": "vscode-chat",
    "Editor-Version": "vscode/1.90.0",
    "Editor-Plugin-Version": "copilot-chat/0.1.0",
  };
}
