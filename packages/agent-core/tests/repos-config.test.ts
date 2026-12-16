/**
 * One list of your code (`[[repos]]`, src/repos.ts): defaults, the older `code_search.repos` and `[[code.repos]]` merged
 * in by folder and name, code search and code sessions reading the merged list, "off until configured" unchanged, and
 * the `/code/repos` shape Settings → Code reads.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parse as parseToml } from "smol-toml";
import { settings, settingsForEnv, settingsFromConfig } from "../src/config.js";
import { codeRoutes } from "../src/code/routes.js";
import { codeSessionsEnabled } from "../src/code/service.js";
import { codeConfigOf, configuredRepos, legacyRepoKeys, searchRepos, sessionRepos, sessionsAllowed } from "../src/repos.js";
import { codeSearch, discoverRepos } from "../src/tools/code-search.js";
import { cleanup, codeHarness, makeRepo, tmp } from "./code-test-utils.js";

const fromToml = (text: string) => settingsFromConfig(parseToml(text) as Record<string, unknown>);

afterAll(cleanup);

describe("[[repos]]: the one list", () => {
  test("defaults: search on, sessions off, the session fields' defaults, ~ expanded", () => {
    const s = fromToml(`[[repos]]\nname = "api"\npath = "~/Code/api"\n`);
    expect(configuredRepos(s)).toEqual([
      { name: "api", path: join(homedir(), "Code/api"), isolation: "clone", setup: [], checks: [], search: true, sessions: false, sources: ["repos"] },
    ]);
    expect(searchRepos(s)).toEqual([{ name: "api", path: join(homedir(), "Code/api") }]);
    expect(sessionRepos(s)).toEqual([]);
    expect(legacyRepoKeys(s)).toEqual([]);
  });

  test("the new key alone: search and sessions each as set, with the session fields", () => {
    const s = fromToml(`
[[repos]]
name = "api"
path = "/code/api"
sessions = true
base = "main"
setup = ["bun install"]
checks = ["bun test"]
allow_write = ["~/.cache/x"]

[[repos]]
name = "infra"
path = "/code/infra"
search = false
sessions = true

[[repos]]
name = "docs"
path = "/code/docs"
`);
    expect(searchRepos(s).map((r) => r.name)).toEqual(["api", "docs"]);
    expect(sessionRepos(s)).toEqual([
      { name: "api", path: "/code/api", base: "main", isolation: "clone", setup: ["bun install"], checks: ["bun test"], allow_write: [join(homedir(), ".cache/x")] },
      { name: "infra", path: "/code/infra", isolation: "clone", setup: [], checks: [] },
    ]);
    expect(sessionsAllowed(s)).toBe(true);
    expect(legacyRepoKeys(s)).toEqual([]);
  });

  test("the old keys alone: code_search.repos is search only, [[code.repos]] is sessions only with its fields, exactly as before", () => {
    const s = fromToml(`
[code_search]
repos = [{ name = "api", path = "/code/api" }, { name = "web", path = "/code/web" }]

[[code.repos]]
name = "svc"
path = "/code/svc"
base = "develop"
isolation = "worktree"
setup = ["make"]
checks = ["make test"]
policy = { allow = ["make *"] }
`);
    expect(searchRepos(s)).toEqual([{ name: "api", path: "/code/api" }, { name: "web", path: "/code/web" }]);
    // What the code runner is given is the [[code.repos]] entries themselves.
    expect(sessionRepos(s)).toEqual(s.code.repos);
    expect(codeConfigOf(s)).toEqual({ ...s.code, repos: s.code.repos } as never);
    expect(legacyRepoKeys(s)).toEqual(["code_search.repos", "code.repos"]);
    expect(configuredRepos(s).map((r) => [r.name, r.search, r.sessions, r.sources])).toEqual([
      ["api", true, false, ["code_search"]],
      ["web", true, false, ["code_search"]],
      ["svc", false, true, ["code"]],
    ]);
  });

  test("both: merged by folder and name; the same folder under another name stays its own entry", () => {
    const s = fromToml(`
[[repos]]
name = "api"
path = "/code/api"

[code_search]
repos = [{ name = "api", path = "/code/api/" }, { name = "web", path = "/code/web" }, { name = "svc-search", path = "/code/svc" }]

[[code.repos]]
name = "api"
path = "/code/api"
base = "main"

[[code.repos]]
name = "svc"
path = "/code/svc"
`);
    const all = configuredRepos(s);
    expect(all.map((r) => [r.name, r.path, r.search, r.sessions, r.sources])).toEqual([
      ["api", "/code/api", true, true, ["repos", "code_search", "code"]],
      ["web", "/code/web", true, false, ["code_search"]],
      ["svc-search", "/code/svc", true, false, ["code_search"]],
      ["svc", "/code/svc", false, true, ["code"]],
    ]);
    expect(all[0].base).toBe("main");
    // Names neither tool used before don't appear: code search keeps "svc-search", sessions keep "svc".
    expect(searchRepos(s).map((r) => r.name)).toEqual(["api", "web", "svc-search"]);
    expect(sessionRepos(s).map((r) => r.name)).toEqual(["api", "svc"]);
  });

  test("a [[repos]] entry with sessions on keeps its own fields over an older [[code.repos]] one", () => {
    const s = fromToml(`
[[repos]]
name = "api"
path = "/code/api"
sessions = true
base = "trunk"

[[code.repos]]
name = "api"
path = "/code/api"
base = "main"
`);
    expect(sessionRepos(s)).toEqual([{ name: "api", path: "/code/api", base: "trunk", isolation: "clone", setup: [], checks: [] }]);
  });

  test("environments don't change the list", () => {
    const s = fromToml(`
[[repos]]
name = "api"
path = "/code/api"
sessions = true

[environments.prod]
name = "Production"
jira = { url = "https://jira.example" }
`);
    const prod = settingsForEnv(s, "prod");
    expect(configuredRepos(prod)).toEqual(configuredRepos(s));
    expect(sessionRepos(prod)).toEqual(sessionRepos(s));
  });

  test("an invalid [[repos]] name is refused like a [[code.repos]] one", () => {
    expect(() => fromToml(`[[repos]]\nname = "has space"\npath = "/x"\n`)).toThrow();
  });
});

describe("off until configured", () => {
  test("no [code] and no repo allowing sessions: off; search-only repos don't turn sessions on", () => {
    expect(codeSessionsEnabled(fromToml(""))).toBe(false);
    expect(codeSessionsEnabled(fromToml(`[code_search]\nrepos = [{ name = "api", path = "/code/api" }]\n`))).toBe(false);
    expect(codeSessionsEnabled(fromToml(`[[repos]]\nname = "api"\npath = "/code/api"\n`))).toBe(false);
    expect(codeSessionsEnabled(fromToml(`[code]\nenabled = true\n`))).toBe(false);
  });

  test("on with a repo allowing sessions, by either key; [code] enabled = false still turns it off", () => {
    expect(codeSessionsEnabled(fromToml(`[[code.repos]]\nname = "api"\npath = "/code/api"\n`))).toBe(true);
    expect(codeSessionsEnabled(fromToml(`[[repos]]\nname = "api"\npath = "/code/api"\nsessions = true\n`))).toBe(true);
    expect(codeSessionsEnabled(fromToml(`[code]\nenabled = false\n\n[[repos]]\nname = "api"\npath = "/code/api"\nsessions = true\n`))).toBe(false);
  });

  test("the /code/ routes stay a JSON 404 while off", async () => {
    const h = codeHarness([]);
    const a = new Hono();
    a.route("/code/", codeRoutes({ runner: () => h.runner, enabled: () => codeSessionsEnabled(fromToml("")) }));
    const res = await a.request("/code/repos");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });
});

describe("code search reads the merged list", () => {
  const saved = { repos: settings.repos, search: settings.code_search.repos, root: settings.code_search.repos_root };
  afterAll(() => {
    settings.repos = saved.repos;
    settings.code_search.repos = saved.search;
    settings.code_search.repos_root = saved.root;
  });

  test("[[repos]] with search on is searched by name; one with search off isn't; the older key still is", () => {
    const listed = tmp("rye-repos-listed-");
    const hidden = tmp("rye-repos-hidden-");
    const older = tmp("rye-repos-older-");
    for (const dir of [listed, hidden, older]) {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "fee.ts"), "export const unifiedNeedle = 1;\n");
    }
    settings.repos = [
      { name: "listed", path: listed, search: true, sessions: false, isolation: "clone", setup: [], checks: [] },
      { name: "hidden", path: hidden, search: false, sessions: true, isolation: "clone", setup: [], checks: [] },
    ];
    settings.code_search.repos = [{ name: "older", path: older }];
    settings.code_search.repos_root = "";

    expect(discoverRepos()).toEqual([{ name: "listed", path: listed }, { name: "older", path: older }]);
    const out = codeSearch({ pattern: "unifiedNeedle" });
    expect(out).toContain("[listed]");
    expect(out).toContain("[older]");
    expect(out).not.toContain("[hidden]");
  });
});

describe("/code/repos", () => {
  test("each session repo says whether search reads it and the base config.toml sets; the rest are candidates with where they came from", async () => {
    const searchOnly = makeRepo();
    const app = (runner: ReturnType<typeof codeHarness>["runner"]) => {
      const a = new Hono();
      a.route("/code/", codeRoutes({ runner: () => runner, enabled: () => true }));
      return a;
    };
    // Code search reads the session repo ("demo", the harness's) too.
    const holder: { repo?: string } = {};
    const h = codeHarness([], {}, {
      candidates: () => [
        { name: "demo", path: holder.repo as string, from: "config" },
        { name: "web", path: searchOnly, from: "config" },
        { name: "lib", path: "/code/lib", from: "repos_root" },
      ],
      legacyRepoKeys: () => ["code_search.repos"],
    });
    holder.repo = h.repo;
    expect(await (await app(h.runner).request("/code/repos")).json()).toEqual({
      repos: [expect.objectContaining({ name: "demo", path: h.repo, base: "main", configuredBase: "main", search: true, available: true })],
      candidates: [{ name: "web", path: searchOnly, from: "config" }, { name: "lib", path: "/code/lib", from: "repos_root" }],
      legacyKeys: ["code_search.repos"],
    });
    // Sessions only: search off, and no older keys.
    const sessionsOnly = codeHarness([], {}, { candidates: () => [], legacyRepoKeys: () => [] });
    const body = (await (await app(sessionsOnly.runner).request("/code/repos")).json()) as { repos: Array<{ search?: boolean }>; candidates: unknown[]; legacyKeys: unknown[] };
    expect(body.repos[0].search).toBe(false);
    expect(body.candidates).toEqual([]);
    expect(body.legacyKeys).toEqual([]);
  });

  test("without the new deps the response is the older shape", async () => {
    const h = codeHarness([]);
    const a = new Hono();
    a.route("/code/", codeRoutes({ runner: () => h.runner, enabled: () => true }));
    const body = (await (await a.request("/code/repos")).json()) as { repos: Array<Record<string, unknown>>; candidates: unknown[] } & Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["candidates", "repos"]);
    expect(body.candidates).toEqual([]);
    expect(body.repos[0].search).toBeUndefined();
  });

  test("/code/policy keeps its shape", async () => {
    const h = codeHarness([]);
    const a = new Hono();
    a.route("/code/", codeRoutes({ runner: () => h.runner, enabled: () => true }));
    const policy = (await (await a.request("/code/policy")).json()) as Record<string, unknown>;
    expect(Object.keys(policy).sort()).toEqual(["allowedDomains", "rules", "sandbox", "settings"]);
  });
});
