/**
 * The short-lived Copilot bearer (the result of the token exchange) must never reach `process.env`: there,
 * `COPILOT_GITHUB_TOKEN` is the user's own GitHub token, which `copilotEnv()` passes to the Copilot CLI of code
 * sessions. It used to be overwritten by every Copilot chat, so a code session got a bearer that expired.
 *
 * The exchange is injected (`setCopilotTokenExchangeForTests`) and requests go to a fetch that only records
 * them: GitHub and Copilot are never contacted.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { setCopilotTokenExchangeForTests } from "../src/copilot-auth.js";
import { copilotEnv } from "../src/harness/env.js";
import { apiKeyFor, copilotCompat, models, type ResolvedModel } from "../src/llm-provider.js";

const EXCHANGED = "tid=exchanged-short-lived;exp=1";
const USER_TOKEN = "github_pat_users_own_token";

const copilotModel: ResolvedModel = {
  id: "gpt-4.1",
  name: "GitHub Copilot",
  api: "openai-completions",
  provider: "github-copilot",
  baseUrl: "https://copilot.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 16384,
  compat: copilotCompat("openai-completions"),
};

const saved = process.env.COPILOT_GITHUB_TOKEN;
afterEach(() => {
  setCopilotTokenExchangeForTests(null);
  if (saved === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
  else process.env.COPILOT_GITHUB_TOKEN = saved;
});

function injectExchange(): { count: () => number } {
  let n = 0;
  setCopilotTokenExchangeForTests(async () => {
    n++;
    return { bearer: EXCHANGED, expiresAt: Date.now() / 1000 + 1800 };
  });
  return { count: () => n };
}

/** The Authorization header of the one request a call makes, sent to a fetch that answers 400 so nothing goes further. */
async function authorizationSent(apiKey: string): Promise<string | null> {
  let auth: string | null = null;
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    auth = new Headers(init?.headers).get("authorization");
    return new Response(JSON.stringify({ error: { message: "stop here" } }), { status: 400, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const context: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
  await models.stream(copilotModel as unknown as Model<Api>, context, { apiKey, fetch, maxRetries: 0 }).result();
  return auth;
}

describe("the exchanged Copilot token", () => {
  test("is the call's key and never replaces the user's COPILOT_GITHUB_TOKEN", async () => {
    process.env.COPILOT_GITHUB_TOKEN = USER_TOKEN;
    const exchange = injectExchange();

    const key = await apiKeyFor(copilotModel);
    expect(key).toBe(EXCHANGED);
    expect(exchange.count()).toBe(1);
    // The request carries the exchanged bearer: pi-ai's Models API uses the call's key, not the environment.
    expect(await authorizationSent(key)).toBe(`Bearer ${EXCHANGED}`);

    // Cached in memory: a second call doesn't exchange again.
    expect(await apiKeyFor(copilotModel)).toBe(EXCHANGED);
    expect(exchange.count()).toBe(1);

    expect(process.env.COPILOT_GITHUB_TOKEN).toBe(USER_TOKEN);
    expect(copilotEnv().COPILOT_GITHUB_TOKEN).toBe(USER_TOKEN);
  });

  test("leaves COPILOT_GITHUB_TOKEN unset when the user never set it", async () => {
    delete process.env.COPILOT_GITHUB_TOKEN;
    injectExchange();
    const key = await apiKeyFor(copilotModel);
    expect(await authorizationSent(key)).toBe(`Bearer ${EXCHANGED}`);
    expect(process.env.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect("COPILOT_GITHUB_TOKEN" in copilotEnv()).toBe(false);
  });

  test("no source file writes the Copilot token into process.env", () => {
    const src = join(import.meta.dir, "..", "src");
    const glob = new Bun.Glob("**/*.ts");
    const writers: string[] = [];
    for (const file of glob.scanSync(src)) {
      const text = readFileSync(join(src, file), "utf8");
      if (/process\.env(\.COPILOT_GITHUB_TOKEN|\[\s*["']COPILOT_GITHUB_TOKEN["']\s*\])\s*=(?!=)/.test(text)) writers.push(file);
    }
    expect(writers).toEqual([]);
  });
});

describe("a Copilot chat through the agent loop", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test(
    "sends the exchanged token as the key and leaves the user's token for code sessions",
    () => {
      const root = mkdtempSync(join(tmpdir(), "rye-copilot-token-"));
      dirs.push(root);
      const data = join(root, "data");
      const cfg = join(root, "config");
      const outFile = join(root, "result.json");
      Bun.spawnSync(["mkdir", "-p", data, cfg]);
      // Copilot only, explicit tiers (no catalog lookup), Copilot and Ollama on a closed local port.
      writeFileSync(
        join(cfg, "config.toml"),
        'llm_provider = ["copilot"]\n\n[copilot]\nbase_url = "http://127.0.0.1:9"\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\n\n' +
          '[models]\nlow = "gpt-4.1"\nmedium = "gpt-4.1"\nhigh = "gpt-4.1"\n\n[decision]\nprovider = "off"\n',
      );
      const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "copilot-token-run.ts")], {
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root, // no OAuth token of the user's is read
          TMPDIR: process.env.TMPDIR ?? "",
          RYE_DATA_DIR: data,
          RYE_CONFIG_DIR: cfg,
          RYE_PII_KEYCHAIN: "0",
          RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
          NODE_ENV: "test",
          COPILOT_GITHUB_TOKEN: USER_TOKEN,
          COPILOT_TOKEN_OUT: outFile,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) throw new Error(`the run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
      const r = JSON.parse(readFileSync(outFile, "utf8")) as {
        before: string | null;
        after: string | null;
        copilotEnvToken: string | null;
        exchanged: string;
        exchanges: number;
        keys: unknown[];
        providers: string[];
        events: string[];
        outside: string[];
      };
      expect(r.events).toContain("done");
      // The loop's model calls went to Copilot with the exchanged bearer as their key.
      expect(r.providers.length).toBeGreaterThan(0);
      expect(r.providers.every((p) => p === "github-copilot")).toBe(true);
      expect(r.keys.every((k) => k === r.exchanged)).toBe(true);
      expect(r.exchanges).toBeGreaterThan(0);
      // The user's own token is still there, and it is what a code session's Copilot CLI would get.
      expect(r.before).toBe(USER_TOKEN);
      expect(r.after).toBe(USER_TOKEN);
      expect(r.copilotEnvToken).toBe(USER_TOKEN);
      expect(r.outside).toEqual([]);
    },
    60_000,
  );
});
