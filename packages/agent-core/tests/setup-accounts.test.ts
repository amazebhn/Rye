/**
 * Whose sign-in each hosted provider uses (setup/providers.ts): every file format read from fixture text in a temporary
 * home, GitHub's `/user` through an injected fetch, and keys never shown beyond their last four characters. Nothing
 * here reads the real home folder, the Keychain or the network.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupSteps, signedInWords, type SetupOverview } from "@rye/shared";
import type { Settings } from "../src/config.js";
import { copilotSignIns } from "../src/copilot-auth.js";
import { buildChecks, recommendedModels } from "../src/setup/checks.js";
import { probeOllama } from "../src/setup/ollama.js";
import {
  copilotCliSignIn,
  copilotSignIn,
  detectClaudeSignIn,
  forgetGithubLoginsForTests,
  githubLogin,
  maskedKey,
  signedInAccounts,
} from "../src/setup/providers.js";

const dirs: string[] = [];
let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rye-accounts-"));
  dirs.push(home);
  forgetGithubLoginsForTests();
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const put = (rel: string, text: string) => {
  const path = join(home, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

/** A fetch that answers GitHub's /user with `login` (or a status), recording what it was asked. */
function githubFetch(answer: { login?: string; status?: number; throws?: boolean }) {
  const calls: { url: string; auth: string | null }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    if (answer.throws) throw new Error("offline");
    return new Response(JSON.stringify(answer.login ? { login: answer.login } : { message: "Bad credentials" }), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { fn, calls };
}
const noFetch = (() => {
  throw new Error("nothing should be fetched");
}) as unknown as typeof fetch;

describe("Copilot's sign-in files", () => {
  test("hosts.json and apps.json name the user; oauth.json gives only a token", () => {
    put(".config/github-copilot/oauth.json", JSON.stringify({ "https://github.com/login/oauth": [{ accessToken: "gho_oauth", scopes: "read:user" }] }));
    put(".config/github-copilot/hosts.json", JSON.stringify({ "github.com": { user: "vimuser", oauth_token: "gho_hosts" } }));
    put(".config/github-copilot/apps.json", JSON.stringify({ "github.com:Iv1.b507a08c87ecfe98": { user: "octocat", oauth_token: "ghu_apps", githubAppId: "Iv1.b507a08c87ecfe98" } }));
    const entries = [...copilotSignIns(join(home, ".config/github-copilot"))];
    expect(entries).toEqual([
      { token: "gho_oauth", host: "github.com", file: "oauth.json" },
      { token: "gho_hosts", host: "github.com", file: "hosts.json", login: "vimuser" },
      { token: "ghu_apps", host: "github.com", file: "apps.json", login: "octocat" },
    ]);
  });

  test("the login from apps.json, with an Enterprise host as its detail; nothing fetched", async () => {
    put(".config/github-copilot/apps.json", JSON.stringify({ "github.acme.com:Iv1.x": { user: "sam", oauth_token: "ghu_x" } }));
    expect(await copilotSignIn({ env: {}, home, fetch: noFetch })).toEqual({
      found: true,
      account: { label: "@sam", detail: "github.acme.com", source: "apps.json", kind: "account" },
    });
  });

  test("XDG_CONFIG_HOME moves the folder", async () => {
    put("xdg/github-copilot/hosts.json", JSON.stringify({ "github.com": { user: "octocat", oauth_token: "gho_1" } }));
    expect((await copilotSignIn({ env: { XDG_CONFIG_HOME: join(home, "xdg") }, home: "/nowhere", fetch: noFetch })).account?.label).toBe("@octocat");
  });

  test("a token alone asks GitHub's /user with it, once", async () => {
    put(".config/github-copilot/oauth.json", JSON.stringify({ "https://github.com/login/oauth": [{ accessToken: "gho_secret" }] }));
    const gh = githubFetch({ login: "octocat" });
    const first = await copilotSignIn({ env: {}, home, fetch: gh.fn });
    expect(first).toEqual({ found: true, account: { label: "@octocat", source: "GitHub", kind: "account" } });
    expect(gh.calls).toEqual([{ url: "https://api.github.com/user", auth: "Bearer gho_secret" }]);
    await copilotSignIn({ env: {}, home, fetch: gh.fn });
    expect(gh.calls.length).toBe(1);
  });

  test("GitHub not answering: signed in, account unknown, silently", async () => {
    put(".config/github-copilot/oauth.json", JSON.stringify({ "https://github.com/login/oauth": [{ accessToken: "gho_secret" }] }));
    expect(await copilotSignIn({ env: {}, home, fetch: githubFetch({ throws: true }).fn })).toEqual({ found: true, account: null });
  });

  test("no files: not found", async () => {
    expect(await copilotSignIn({ env: {}, home, fetch: noFetch })).toEqual({ found: false, account: null });
  });
});

describe("GitHub's /user", () => {
  test("a failure isn't asked again for a minute; a login is kept", async () => {
    let t = 1_000_000;
    const bad = githubFetch({ status: 401 });
    expect(await githubLogin("tok", bad.fn, () => t)).toBeNull();
    expect(await githubLogin("tok", bad.fn, () => t + 30_000)).toBeNull();
    expect(bad.calls.length).toBe(1);
    t += 61_000;
    const good = githubFetch({ login: "octocat" });
    expect(await githubLogin("tok", good.fn, () => t)).toBe("octocat");
    expect(await githubLogin("tok", noFetch, () => t + 10 ** 9)).toBe("octocat");
  });
});

describe("the Copilot CLI", () => {
  test("its config.json after the comment lines: last_logged_in_user", async () => {
    put(
      ".copilot/config.json",
      `// User settings belong in settings.json.\n// This file is managed automatically.\n${JSON.stringify({
        logged_in_users: [{ host: "https://github.com", login: "other" }, { host: "https://github.com", login: "octocat" }],
        last_logged_in_user: { host: "https://github.com", login: "octocat" },
      })}`,
    );
    expect(await copilotCliSignIn({ env: {}, home, fetch: noFetch })).toEqual({ found: true, account: { label: "@octocat", source: "Copilot CLI", kind: "account" } });
  });

  test("COPILOT_HOME, and logged_in_users when there is no last user", async () => {
    put("cli/config.json", JSON.stringify({ logged_in_users: [{ host: "https://github.acme.com", login: "sam" }] }));
    expect((await copilotCliSignIn({ env: { COPILOT_HOME: join(home, "cli") }, home, fetch: noFetch })).account).toEqual({
      label: "@sam",
      detail: "github.acme.com",
      source: "Copilot CLI",
      kind: "account",
    });
  });

  test("a config without a login: not found", async () => {
    put(".copilot/config.json", `// managed\n${JSON.stringify({ firstLaunchAt: "2026-01-01" })}`);
    expect(await copilotCliSignIn({ env: {}, home, fetch: noFetch })).toEqual({ found: false, account: null });
  });

  test("COPILOT_GITHUB_TOKEN is named by GitHub, else as the variable", async () => {
    const gh = githubFetch({ login: "tokenuser" });
    expect((await copilotCliSignIn({ env: { COPILOT_GITHUB_TOKEN: "github_pat_abc" }, home, fetch: gh.fn })).account).toEqual({
      label: "@tokenuser",
      source: "COPILOT_GITHUB_TOKEN",
      kind: "account",
    });
    expect(gh.calls[0].auth).toBe("Bearer github_pat_abc");
    forgetGithubLoginsForTests();
    expect((await copilotCliSignIn({ env: { COPILOT_GITHUB_TOKEN: "github_pat_abc" }, home, fetch: githubFetch({ throws: true }).fn })).account).toEqual({
      label: "token from COPILOT_GITHUB_TOKEN",
      source: "COPILOT_GITHUB_TOKEN",
      kind: "token",
    });
  });
});

describe("Claude", () => {
  const claudeJson = (account: Record<string, unknown>) => put(".claude.json", JSON.stringify({ numStartups: 3, oauthAccount: account }));
  const read = (p: string) => readFileSync(p, "utf8");

  test("Claude Code's account: email, name and organization", () => {
    claudeJson({ accountUuid: "u", emailAddress: "sam@acme.com", displayName: "Sam", organizationName: "Acme Inc", organizationUuid: "o" });
    expect(detectClaudeSignIn({}, read, home)).toEqual({ via: "claude-code", account: { label: "sam@acme.com", detail: "Sam · Acme Inc", source: "Claude Code", kind: "account" } });
  });

  test("a personal organization isn't repeated; CLAUDE_CONFIG_DIR moves the file", () => {
    put("cfg/.claude.json", JSON.stringify({ oauthAccount: { emailAddress: "sam@acme.com", organizationName: "sam@acme.com's Organization" } }));
    expect(detectClaudeSignIn({ CLAUDE_CONFIG_DIR: join(home, "cfg") }, read, "/nowhere")?.account).toEqual({ label: "sam@acme.com", source: "Claude Code", kind: "account" });
  });

  test("an account without a name: signed in, account unknown", () => {
    claudeJson({ accountUuid: "u" });
    const c = detectClaudeSignIn({}, read, home);
    expect(c).toEqual({ via: "claude-code" });
    expect(signedInWords({ found: true, account: c?.account })).toBe("signed in (account unknown)");
  });

  test("an API key shows its last four characters, never more", () => {
    const key = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ-wxyz";
    const c = detectClaudeSignIn({ ANTHROPIC_API_KEY: key }, read, home);
    expect(c?.account).toEqual({ label: "API key …wxyz", source: "ANTHROPIC_API_KEY", kind: "key" });
    expect(JSON.stringify(c)).not.toContain(key.slice(0, -4));
    expect(maskedKey("short-key")).toBe("API key");
  });

  test("a token: named by its variable, Claude Code's own account beside it", () => {
    expect(detectClaudeSignIn({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret" }, read, home)?.account).toEqual({
      label: "token from CLAUDE_CODE_OAUTH_TOKEN",
      source: "CLAUDE_CODE_OAUTH_TOKEN",
      kind: "token",
    });
    claudeJson({ emailAddress: "sam@acme.com" });
    const c = detectClaudeSignIn({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret" }, read, home);
    expect(c?.account?.detail).toBe("Claude Code itself: sam@acme.com");
    expect(JSON.stringify(c)).not.toContain("secret");
  });

  test("signedInAccounts gathers all three", async () => {
    claudeJson({ emailAddress: "sam@acme.com" });
    put(".config/github-copilot/hosts.json", JSON.stringify({ "github.com": { user: "octocat", oauth_token: "gho_1" } }));
    const a = await signedInAccounts({ env: {}, home, readFile: read, fetch: noFetch });
    expect(a.claude.account?.label).toBe("sam@acme.com");
    expect(a.copilot.account?.label).toBe("@octocat");
    expect(a.copilotCli).toEqual({ found: false, account: null });
  });
});

describe("what people read", () => {
  test("signedInWords", () => {
    expect(signedInWords({ found: false, account: null })).toBe("not signed in");
    expect(signedInWords({ found: true, account: null })).toBe("signed in (account unknown)");
    expect(signedInWords({ found: true, account: { label: "@octocat", source: "apps.json", kind: "account" } })).toBe("signed in as @octocat");
    expect(signedInWords({ found: true, account: { label: "sam@acme.com", detail: "Acme Inc", source: "Claude Code", kind: "account" } })).toBe(
      "signed in as sam@acme.com (Acme Inc)",
    );
    expect(signedInWords({ found: true, account: { label: "API key …1234", source: "ANTHROPIC_API_KEY", kind: "key" } })).toBe("using API key …1234");
  });

  const settings = (over: { harness?: "pi" | "claude"; llm_provider?: string[] } = {}) =>
    ({
      harness: over.harness ?? "pi",
      llm_provider: over.llm_provider ?? ["ollama"],
      ollama: { base_url: "http://localhost:11434", model: "llama3.1", embedding_model: "nomic-embed-text" },
      decision: { provider: "off", model: "" },
    }) as unknown as Settings;

  test("the checks say whose sign-in it is", async () => {
    const probe = await probeOllama("http://localhost:11434", (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch);
    const checks = (over: Partial<Parameters<typeof buildChecks>[0]>) => {
      const s = over.settings ?? settings();
      return buildChecks({
        settings: s,
        probe,
        models: recommendedModels(s, probe, 32 * 1024 ** 3),
        claude: null,
        copilot: false,
        configFile: "/tmp/c.toml",
        configExists: true,
        databases: [],
        ollamaApp: null,
        ollamaOnPath: false,
        platform: "darwin",
        ...over,
      });
    };
    const byId = (list: ReturnType<typeof checks>, id: string) => list.find((c) => c.id === id)!;
    const octocat = { label: "@octocat", source: "apps.json", kind: "account" as const };
    expect(byId(checks({ settings: settings({ llm_provider: ["copilot"] }), copilot: true, copilotAccount: octocat }), "copilot.signed-in").reason).toBe(
      "Signed in as @octocat, from VS Code.",
    );
    expect(byId(checks({ copilot: true, copilotAccount: null }), "copilot.signed-in").reason).toBe("Signed in (account unknown), from VS Code. Rye isn't using it yet.");
    const sam = { via: "claude-code" as const, account: { label: "sam@acme.com", detail: "Acme Inc", source: "Claude Code", kind: "account" as const } };
    expect(byId(checks({ settings: settings({ harness: "claude" }), claude: sam }), "claude.signed-in").reason).toBe("Claude Code is signed in as sam@acme.com (Acme Inc).");
    expect(byId(checks({ claude: { via: "api-key", account: { label: "API key …wxyz", source: "ANTHROPIC_API_KEY", kind: "key" } } }), "claude.signed-in").reason).toBe(
      "Claude Code is using API key …wxyz. Rye isn't using Claude yet.",
    );
  });

  test("the checklist's sign-in step names the account", () => {
    const o = {
      providers: {
        copilot: { found: true, listed: true, account: { label: "@octocat", source: "apps.json", kind: "account" } },
        claude: { found: false, via: null, account: null, on: false },
        ollama: { listed: false },
        auto: "copilot",
      },
      state: { skipped: [], completed: [] },
      checks: [],
      ollama: { reachable: false, installed: false, local: true, url: "", version: null },
      models: { embedding: { installed: false }, decision: { installed: false }, chat: { configuredInstalled: false, options: [] } },
      databases: [],
    } as unknown as SetupOverview;
    expect(setupSteps(o)[0].summary).toBe("GitHub Copilot · signed in as @octocat");
  });
});
