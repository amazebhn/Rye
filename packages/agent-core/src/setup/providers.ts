/**
 * Which hosted sign-ins are on this computer, and whose they are, found without starting anything
 * (docs/design/onboarding.md §7.2): Claude Code's account from its own config file, or a key or token in the
 * environment; Copilot's from VS Code's or copilot.vim's files (copilot-auth.ts); the Copilot CLI's from its config
 * file. Never Claude Code or any CLI itself, never the Keychain. The one network call: when a GitHub token is all
 * there is (COPILOT_GITHUB_TOKEN, or a sign-in file without a login), GitHub's own `GET /user` with that token, to
 * learn its login (`githubLogin`); the token goes to GitHub only, as the Copilot token exchange already sends it.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderAccount, SignedIn } from "@rye/shared";
import { copilotConfigDir, copilotSignIns } from "../copilot-auth.js";

export interface ClaudeSignIn {
  via: "claude-code" | "api-key" | "token";
  /** Whose sign-in it is, when that can be told. */
  account?: ProviderAccount;
}

type Env = Record<string, string | undefined>;
type ReadFile = (path: string) => string;
const readText: ReadFile = (p) => readFileSync(p, "utf8");

/** An API key as people may see it: its last four characters, and none of a key too short to spare them. */
export function maskedKey(key: string): string {
  const k = key.trim();
  return k.length >= 16 ? `API key …${k.slice(-4)}` : "API key";
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Claude Code's account from its `.claude.json` (`oauthAccount`: emailAddress, displayName, organizationName). */
function claudeCodeAccount(env: Env, readFile: ReadFile, home: string): { found: boolean; account?: ProviderAccount } {
  const file = join(env.CLAUDE_CONFIG_DIR?.trim() || home, ".claude.json");
  try {
    const data = JSON.parse(readFile(file)) as { oauthAccount?: Record<string, unknown> };
    const acc = data.oauthAccount;
    if (!acc || typeof acc !== "object") return { found: false };
    const email = str(acc.emailAddress);
    const name = str(acc.displayName) ?? str(acc.fullName);
    const org = str(acc.organizationName);
    // A personal account's organization is "<email>'s Organization": saying it again adds nothing.
    const orgShown = org && !(email && org.toLowerCase().includes(email.toLowerCase())) ? org : undefined;
    const label = email ?? name;
    if (!label) return { found: true };
    const detail = [email && name && name !== email ? name : undefined, orgShown].filter(Boolean).join(" · ");
    return { found: true, account: { label, ...(detail ? { detail } : {}), source: "Claude Code", kind: "account" } };
  } catch {
    // No file, or not JSON: not signed in as far as can be told.
    return { found: false };
  }
}

/**
 * Claude Code's sign-in as this computer has it, in the order Claude Code itself takes them: a token
 * (`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`), `ANTHROPIC_API_KEY`, else the account Claude Code's own
 * `.claude.json` names (in `CLAUDE_CONFIG_DIR` when that is set, else the home folder). The credentials themselves sit
 * in the Keychain and are never read here. A token's owner can't be read locally: the account file's, if any, is
 * named as Claude Code's own sign-in beside it.
 */
export function detectClaudeSignIn(env: Env = process.env, readFile: ReadFile = readText, home: string = homedir()): ClaudeSignIn | null {
  const tokenVar = env.ANTHROPIC_AUTH_TOKEN?.trim() ? "ANTHROPIC_AUTH_TOKEN" : env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ? "CLAUDE_CODE_OAUTH_TOKEN" : null;
  if (tokenVar) {
    const own = claudeCodeAccount(env, readFile, home).account;
    return {
      via: "token",
      account: { label: `token from ${tokenVar}`, ...(own?.kind === "account" ? { detail: `Claude Code itself: ${own.label}` } : {}), source: tokenVar, kind: "token" },
    };
  }
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (key) return { via: "api-key", account: { label: maskedKey(key), source: "ANTHROPIC_API_KEY", kind: "key" } };
  const file = claudeCodeAccount(env, readFile, home);
  return file.found ? { via: "claude-code", ...(file.account ? { account: file.account } : {}) } : null;
}

// ---------------------------------------------------------------------------
// GitHub's login for a bare token
// ---------------------------------------------------------------------------

const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_TIMEOUT_MS = 3_000;
/** A failed lookup isn't asked again for a minute; a found login is kept for the process. */
const GITHUB_RETRY_MS = 60_000;

/** By a hash of the token, never the token. */
const loginCache = new Map<string, { login: string | null; at: number }>();
const pendingLogins = new Map<string, Promise<string | null>>();

/** Tests only: forget every looked-up login. */
export function forgetGithubLoginsForTests(): void {
  loginCache.clear();
  pendingLogins.clear();
}

/**
 * The GitHub login a token belongs to, from GitHub's `GET /user` with that token (to api.github.com only, 3 s).
 * Cached for the process; a failure is silent (null) and not asked again for a minute.
 */
export async function githubLogin(token: string, fetchFn: typeof fetch = fetch, now: () => number = Date.now): Promise<string | null> {
  const key = createHash("sha256").update(token).digest("hex");
  const hit = loginCache.get(key);
  if (hit && (hit.login !== null || now() - hit.at < GITHUB_RETRY_MS)) return hit.login;
  const pending = pendingLogins.get(key);
  if (pending) return pending;
  const ask = (async () => {
    let login: string | null = null;
    try {
      const res = await fetchFn(GITHUB_USER_URL, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "rye-agent/1.0" },
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      });
      if (res.ok) login = str(((await res.json()) as { login?: unknown }).login) ?? null;
    } catch {
      login = null;
    }
    loginCache.set(key, { login, at: now() });
    pendingLogins.delete(key);
    return login;
  })();
  pendingLogins.set(key, ask);
  return ask;
}

// ---------------------------------------------------------------------------
// Copilot: VS Code's sign-in (chats) and the Copilot CLI's (code sessions)
// ---------------------------------------------------------------------------

export interface AccountSources {
  env?: Env;
  readFile?: ReadFile;
  home?: string;
  /** For GitHub's `/user` only. */
  fetch?: typeof fetch;
}

const githubAccount = (login: string, host: string, source: string): ProviderAccount => ({
  label: `@${login}`,
  ...(host && host !== "github.com" ? { detail: host } : {}),
  source,
  kind: "account",
});

/**
 * The Copilot sign-in Rye's chats use (VS Code's or copilot.vim's files, the same ones the token exchange reads): the
 * first entry's login as the file names it, else GitHub's answer for its token (github.com only).
 */
export async function copilotSignIn(o: AccountSources = {}): Promise<SignedIn> {
  const env = o.env ?? process.env;
  const entries = [...copilotSignIns(copilotConfigDir(env, o.home ?? homedir()), o.readFile ?? readText)];
  const first = entries[0];
  if (!first) return { found: false, account: null };
  const named = entries.find((e) => e.token === first.token && e.login) ?? (first.login ? first : null);
  if (named?.login) return { found: true, account: githubAccount(named.login, named.host, named.file) };
  if (first.host !== "github.com") return { found: true, account: null };
  const login = await githubLogin(first.token, o.fetch ?? fetch);
  return { found: true, account: login ? githubAccount(login, first.host, "GitHub") : null };
}

/** The Copilot CLI's config (`$COPILOT_HOME/config.json`, else `~/.copilot/config.json`): JSON after `//` comment lines. */
function copilotCliConfig(env: Env, readFile: ReadFile, home: string): Record<string, unknown> | null {
  try {
    const text = readFile(join(env.COPILOT_HOME?.trim() || join(home, ".copilot"), "config.json"));
    const json = text
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    const data = JSON.parse(json) as unknown;
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const cliUser = (v: unknown): { login: string; host: string } | null => {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const login = str(o.login) ?? str(o.user);
  if (!login) return null;
  let host = "github.com";
  try {
    host = new URL(str(o.host) ?? "https://github.com").host || host;
  } catch {
    host = str(o.host) ?? host;
  }
  return { login, host };
};

/**
 * The Copilot CLI's sign-in (the `acp:copilot` code engine): `COPILOT_GITHUB_TOKEN`, the only token Rye passes it
 * (harness/env.ts `copilotEnv`), named by GitHub's `/user`; else the CLI's own login from its config file
 * (`last_logged_in_user`, else the first of `logged_in_users`). Where the CLI keeps its login in the Keychain, the
 * file still names the user; nothing reads the Keychain here. found is false when neither says anything: the CLI may
 * still be signed in (availability is the engine's own check).
 */
export async function copilotCliSignIn(o: AccountSources = {}): Promise<SignedIn> {
  const env = o.env ?? process.env;
  const token = env.COPILOT_GITHUB_TOKEN?.trim();
  if (token) {
    const login = await githubLogin(token, o.fetch ?? fetch);
    return { found: true, account: login ? githubAccount(login, "github.com", "COPILOT_GITHUB_TOKEN") : { label: "token from COPILOT_GITHUB_TOKEN", source: "COPILOT_GITHUB_TOKEN", kind: "token" } };
  }
  const config = copilotCliConfig(env, o.readFile ?? readText, o.home ?? homedir());
  if (!config) return { found: false, account: null };
  const users = Array.isArray(config.logged_in_users) ? config.logged_in_users : [];
  const user = cliUser(config.last_logged_in_user) ?? users.map(cliUser).find((u) => u !== null) ?? null;
  return user ? { found: true, account: githubAccount(user.login, user.host, "Copilot CLI") } : { found: false, account: null };
}

/** Each hosted sign-in on this computer and whose it is (setup's checks, Settings → Models, Settings → Code). */
export interface SignedInAccounts {
  /** Claude Code's sign-in (the Claude harness and the `claude` code engine). */
  claude: SignedIn;
  /** The Copilot sign-in Rye's chats use (VS Code's files). */
  copilot: SignedIn;
  /** The Copilot CLI's (the `acp:copilot` code engine). */
  copilotCli: SignedIn;
}

/** Who each provider is signed in as. Local files first; GitHub's `/user` only for a bare token (cached, 3 s). */
export async function signedInAccounts(o: AccountSources = {}): Promise<SignedInAccounts> {
  const claude = detectClaudeSignIn(o.env ?? process.env, o.readFile ?? readText, o.home ?? homedir());
  const [copilot, copilotCli] = await Promise.all([copilotSignIn(o), copilotCliSignIn(o)]);
  return { claude: { found: !!claude, account: claude?.account ?? null }, copilot, copilotCli };
}
