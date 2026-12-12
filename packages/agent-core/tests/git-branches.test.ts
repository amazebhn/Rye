/**
 * Which branch a repo is on and how stale it is, reading other refs without a checkout, and the once-per-chat note
 * (tools/git-repo.ts, git_branches_tool in tools/git.ts, `ref` on the code-search and read tools).
 *
 * Everything runs on temporary repos: a bare "remote", clones of it, and repos without one. The remote is a path, so
 * a fetch never leaves the machine.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "../src/config.js";
import { codeSearch, fileSearch, readCode, symbolSearch } from "../src/tools/code-search.js";
import { checkoutNoteFor, gitBranches, gitLog, planGitFetch } from "../src/tools/git.js";
import { checkoutLine, checkoutNotes, repoState, resetCheckoutNotesForTests, verifyRef, type RepoState } from "../src/tools/git-repo.js";
import { gateScriptRun, resolvePendingScript } from "../src/skill/script-approval.js";

const DAY = 24 * 60 * 60 * 1000;
let dir: string;
let remote: string;
let work: string;
let other: string;
let plain: string;
let trunk: string;
let detached: string;
const saved = { repos: settings.code_search.repos, root: settings.code_search.repos_root };

let tick = 0;
function git(cwd: string, args: string[]): string {
  // Commits a minute apart, so "newest first" is well defined.
  const date = new Date(Date.UTC(2026, 10, 1) + tick++ * 60_000).toISOString();
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
    stdio: "pipe",
  }).toString();
}

function commit(cwd: string, file: string, content: string, message: string): void {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message]);
}

function setFetchedAgo(repo: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  utimesSync(join(repo, ".git", "FETCH_HEAD"), t, t);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-git-branches-"));
  remote = join(dir, "remote.git");
  git(dir, ["init", "-q", "--bare", "-b", "main", remote]);

  // A seed clone builds main, develop and feature/x on the remote.
  const seed = join(dir, "seed");
  git(dir, ["clone", "-q", remote, seed]);
  git(seed, ["checkout", "-q", "-b", "main"]);
  commit(seed, "src/orders.ts", "export const fee = 1;\n", "Orders: flat fee");
  commit(seed, ".env", "DB_PASSWORD=hunter2\n", "Add env");
  git(seed, ["tag", "v1"]);
  git(seed, ["push", "-q", "origin", "main", "v1"]);
  git(seed, ["checkout", "-q", "-b", "develop"]);
  commit(seed, "src/develop.ts", "export const wip = true;\n", "Develop work");
  git(seed, ["push", "-q", "origin", "develop"]);
  git(seed, ["checkout", "-q", "-b", "feature/x", "main"]);
  commit(seed, "src/orders.ts", "export const fee = 2;\n", "Feature: bigger fee");
  git(seed, ["push", "-q", "origin", "feature/x"]);

  // The user's checkout: on feature/x, which then moves on the remote (2 commits) while they commit one locally.
  work = join(dir, "work");
  git(dir, ["clone", "-q", remote, work]);
  git(work, ["checkout", "-q", "-b", "feature/x", "--track", "origin/feature/x"]);
  commit(seed, "src/later.ts", "export const later = 1;\n", "Feature: later 1");
  commit(seed, "src/later.ts", "export const later = 2;\n", "Feature: later 2");
  git(seed, ["push", "-q", "origin", "feature/x"]);
  git(seed, ["checkout", "-q", "main"]);
  commit(seed, "src/orders.ts", "export const fee = 3; // main only\nexport function refundOrder() {}\n", "Main: fee 3 and refunds");
  git(seed, ["push", "-q", "origin", "main"]);
  git(work, ["fetch", "-q", "origin"]);
  commit(work, "src/local.ts", "export const mine = 1;\n", "Local work");
  writeFileSync(join(work, "scratch.txt"), "not committed\n");
  writeFileSync(join(work, "src", "orders.ts"), "export const fee = 99; // uncommitted\n");
  setFetchedAgo(work, 9 * DAY);

  // A clone on main, fetched just now: nothing notable.
  other = join(dir, "other");
  git(dir, ["clone", "-q", remote, other]);
  git(other, ["fetch", "-q", "origin"]);

  // No remote, master only.
  plain = join(dir, "plain");
  git(dir, ["init", "-q", "-b", "master", plain]);
  commit(plain, "a.txt", "a\n", "First");

  // No remote, and no main, master or develop.
  trunk = join(dir, "trunk");
  git(dir, ["init", "-q", "-b", "trunk", trunk]);
  commit(trunk, "a.txt", "a\n", "First");

  // A detached HEAD at a tag.
  detached = join(dir, "detached");
  git(dir, ["clone", "-q", remote, detached]);
  git(detached, ["checkout", "-q", "--detach", "v1"]);

  settings.code_search.repos = [
    { name: "work", path: work },
    { name: "other", path: other },
    { name: "plain", path: plain },
  ] as typeof settings.code_search.repos;
  settings.code_search.repos_root = "";
});

afterAll(() => {
  settings.code_search.repos = saved.repos;
  settings.code_search.repos_root = saved.root;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => resetCheckoutNotesForTests());

const state = (repo: string): RepoState => {
  const st = repoState(repo);
  if ("error" in st) throw new Error(st.error);
  return st;
};

describe("the checkout's state", () => {
  test("branch, default branch from origin/HEAD, upstream ahead and behind, fetch age", () => {
    const st = state(work);
    expect(st.branch).toBe("feature/x");
    expect(st.remote).toBe("origin");
    expect(st.defaultBranch).toEqual({ name: "main", ref: "origin/main", how: "origin/HEAD" });
    expect(st.upstream).toEqual({ name: "origin/feature/x", ahead: 1, behind: 2, gone: false });
    expect(st.fetchedFrom).toBe("FETCH_HEAD");
    expect(Math.round((Date.now() - st.fetchedAt!) / DAY)).toBe(9);
  });

  test("the default branch without origin/HEAD, without a remote, and when nothing fits", () => {
    const noHead = join(dir, "no-head");
    git(dir, ["clone", "-q", remote, noHead]);
    git(noHead, ["remote", "set-head", "origin", "-d"]);
    expect(state(noHead).defaultBranch).toEqual({ name: "main", ref: "origin/main", how: "guessed: no origin/HEAD, and main exists" });
    // A repo whose only remote isn't called origin: that one is used.
    git(noHead, ["remote", "rename", "origin", "upstream"]);
    expect(state(noHead).remote).toBe("upstream");
    expect(state(noHead).defaultBranch?.ref).toBe("upstream/main");

    expect(state(plain).defaultBranch).toEqual({ name: "master", ref: "master", how: "guessed: no remote, and master exists" });
    expect(state(plain).remote).toBeNull();
    expect(state(plain).fetchedAt).toBeNull();
    expect(state(trunk).defaultBranch).toBeNull();
  });

  test("a clone never fetched since: the remote-tracking refs' log says when", () => {
    const fresh = join(dir, "fresh");
    git(dir, ["clone", "-q", remote, fresh]);
    const st = state(fresh);
    expect(st.fetchedFrom).toBe("ref log");
    expect(Date.now() - st.fetchedAt!).toBeLessThan(60_000);
  });

  test("a detached HEAD, and what points at it", () => {
    const st = state(detached);
    expect(st.branch).toBeNull();
    expect(st.pointsAt).toContain("v1");
    expect(checkoutLine("detached", st)).toMatch(/^\[detached\] detached at [0-9a-f]{8} \(v1\) \(default main\), last fetched/);
  });

  test("not a repository", () => {
    expect(repoState(dir)).toEqual({ error: expect.stringContaining("is not a git repository") });
  });
});

describe("the once-per-chat note", () => {
  test("its text: off the default branch, a stale fetch, behind its upstream", () => {
    expect(checkoutLine("work", state(work))).toBe(
      "[work] on feature/x (default main), last fetched 9 days ago, 1 ahead and 2 behind origin/feature/x. " +
        "Results come from this checkout and may be out of date: tell the user, and offer git_branches_tool fetch=true (it asks them first); " +
        'ref="origin/main" reads the default branch.',
    );
    // Fresh, on another branch than the default.
    const fresh = { ...state(work), fetchedAt: Date.now() - 3 * 60 * 60_000 };
    expect(checkoutLine("work", fresh)).toBe(
      "[work] on feature/x (default main), last fetched 3 hours ago, 1 ahead and 2 behind origin/feature/x. " +
        'Results come from this checkout; ref="origin/main" reads the default branch, git_branches_tool lists the rest.',
    );
  });

  test("nothing when nothing is notable: on the default branch, fetched within a day, even with its upstream", () => {
    expect(checkoutLine("other", state(other))).toBeNull();
    // No remote at all: nothing to be stale against.
    expect(checkoutLine("plain", state(plain))).toBeNull();
  });

  test("once per chat per repo; another chat hears it again", () => {
    const first = checkoutNotes("chat-1", [{ name: "work", path: work }, { name: "other", path: other }]);
    expect(first).toStartWith("\n\n[work] on feature/x");
    expect(first).not.toContain("[other]");
    expect(checkoutNotes("chat-1", [{ name: "work", path: work }])).toBe("");
    expect(checkoutNotes("chat-2", [{ name: "work", path: work }])).toContain("[work] on feature/x");
    // Outside a chat, none.
    expect(checkoutNotes(undefined, [{ name: "work", path: work }])).toBe("");
  });

  test("which results get it: those read from the checkout, not those given a ref", () => {
    const search = codeSearch({ pattern: "fee", repo_name: "work" });
    expect(checkoutNoteFor("code_search_tool", { pattern: "fee", repo_name: "work" }, search, "s1")).toContain("[work] on feature/x");
    expect(checkoutNoteFor("read_code_tool", { path: "[work] src/orders.ts" }, "x", "s1")).toBe("");
    expect(checkoutNoteFor("read_code_tool", { path: "[work] src/orders.ts" }, "x", "s2")).toContain("[work]");
    expect(checkoutNoteFor("code_search_tool", { pattern: "fee", repo_name: "work", ref: "origin/main" }, "x", "s3")).toBe("");
    expect(checkoutNoteFor("read_code_tool", { path: "[work@origin/main] src/orders.ts" }, "x", "s3")).toBe("");
    expect(checkoutNoteFor("git_log_tool", { repo_path: work, branch: "origin/main" }, "x", "s3")).toBe("");
    expect(checkoutNoteFor("git_log_tool", { repo_path: work }, "x", "s3")).toContain("[work]");
    expect(checkoutNoteFor("sql_query_tool", {}, "x", "s4")).toBe("");
  });
});

describe("git_branches_tool", () => {
  test("the state, then branches newest first", async () => {
    const out = await gitBranches({ repo: "work" });
    expect(out).toContain(`[work] ${work}`);
    expect(out).toContain("Checked out: feature/x. Code search, read_code_tool and git_log_tool read this checkout unless given ref.");
    expect(out).toContain("Default branch: main (origin/main), from origin/HEAD.");
    expect(out).toContain("Upstream: origin/feature/x, 1 ahead, 2 behind.");
    expect(out).toMatch(/Against origin\/main: \d+ ahead, \d+ behind\./);
    expect(out).toMatch(/Last fetched: \d{4}-\d\d-\d\d \d\d:\d\d, 9 days ago \(from origin; FETCH_HEAD\), so remote branches may be out of date\./);
    expect(out).toContain("Uncommitted changes: 2 files.");
    const names = out.split("\n").filter((l) => /^ {2}[* ] /.test(l)).map((l) => l.slice(4).split(/\s+/)[0]);
    // Local work is newest, then what the remote got, then the older branches (the local main is where the clone
    // left it, before develop's commit); origin/HEAD isn't a branch.
    expect(names).toEqual(["feature/x", "origin/main", "origin/feature/x", "origin/develop", "main"]);
    expect(out).toMatch(/^ {2}\* feature\/x +\d{4}-\d\d-\d\d {2}[0-9a-f]{8} {2}Local work {2}\[ahead 1, behind 2\]$/m);
  });

  test("filters and paging", async () => {
    const remoteOnly = await gitBranches({ repo: "work", where: "remote" });
    expect(remoteOnly).toContain("(remote; 1–3 of 3)");
    expect(remoteOnly).not.toMatch(/^ {2}\* /m);
    const local = await gitBranches({ repo: "work", where: "local" });
    expect(local).toContain("(local; 1–2 of 2)");
    expect(await gitBranches({ repo: "work", pattern: "FEATURE" })).toContain('(local and remote, matching "FEATURE"; 1–2 of 2)');
    expect(await gitBranches({ repo: "work", pattern: "origin/*" })).toContain("1–3 of 3");
    const page = await gitBranches({ repo: "work", limit: 2 });
    expect(page).toContain("1–2 of 5");
    expect(page).toContain("(3 more — call again with offset=2, or narrow with pattern or where)");
    const last = await gitBranches({ repo: "work", limit: 2, offset: 4 });
    expect(last).toContain("5–5 of 5");
    expect(last).not.toContain("more —");
    expect(await gitBranches({ repo: "work", offset: 50 })).toContain("No more local and remote branches after the first 50.");
    expect(await gitBranches({ repo: "work", pattern: "nothing-like-it" })).toContain('No local and remote branches, matching "nothing-like-it".');
  });

  test("every configured repo when none is named, a few branches each; an unknown repo is named back", async () => {
    const all = await gitBranches({});
    expect(all).toContain("[work]");
    expect(all).toContain("[other]");
    expect(all).toContain("[plain]");
    expect(all).toContain("Last fetched: no remote.");
    expect(all).toContain("Default branch: master, guessed: no remote, and master exists.");
    expect(await gitBranches({ repo: "nope" })).toBe("No repo 'nope'. Configured: work, other, plain.");
    // Any repo by path, as git_log_tool takes them.
    expect(await gitBranches({ repo: trunk })).toContain("Default branch: unknown (no remote/HEAD, and none of main, master, develop exists).");
    expect(await gitBranches({ repo: detached })).toMatch(/Checked out: nothing, HEAD is detached at [0-9a-f]{8} \(v1\)/);
  });

  test("read-only: listing writes nothing in the repo", async () => {
    const snapshot = () => readdirSync(join(work, ".git")).map((f) => `${f}:${statSync(join(work, ".git", f)).mtimeMs}`).sort().join("|");
    const before = snapshot();
    await gitBranches({ repo: "work" });
    codeSearch({ pattern: "fee", repo_name: "work", ref: "origin/main" });
    readCode({ path: "src/orders.ts", repo_name: "work", ref: "origin/main" });
    expect(snapshot()).toBe(before);
  });

  test("fetch: refused without the user's yes; with it, fetches and shows the new state", async () => {
    const copy = join(dir, "fetch-copy");
    git(dir, ["clone", "-q", remote, copy]);
    git(copy, ["reset", "-q", "--hard", "HEAD~1"]);
    git(copy, ["branch", "-q", "--set-upstream-to=origin/main"]);
    git(copy, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(state(copy).upstream?.behind).toBe(0);

    expect(await gitBranches({ repo: copy, fetch: true })).toContain("Fetching needs the user's yes");
    const plan = planGitFetch({ repo: copy, fetch: true });
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.question).toStartWith("Fetch fetch-copy (from origin, last fetched just now)? This downloads what the remote has now");
    expect(gateScriptRun("chat-f", plan.fingerprint)).toEqual({ action: "ask" });
    expect(resolvePendingScript("chat-f", "Allow once")).toBe("approved");
    const gate = gateScriptRun("chat-f", plan.fingerprint);
    if (gate.action !== "run") throw new Error("expected a run");
    const out = await gitBranches({ repo: copy, fetch: true }, gate.token);
    expect(out).toContain("[fetch-copy] Fetched origin.");
    expect(out).toContain("Upstream: origin/main, 0 ahead, 1 behind.");
    // The token is spent: the same token can't fetch again.
    expect(await gitBranches({ repo: copy, fetch: true }, gate.token)).toContain("Fetching needs the user's yes");
    // A repo without a remote has nothing to fetch.
    expect(planGitFetch({ repo: "plain" })).toEqual({ error: "Nothing to fetch: no remote is set up for that repo." });
  });
});

describe("a fetch through the agent loop", () => {
  test(
    "asked every time: the question, then the fetch on 'Allow once', then asked again and refused on 'Deny'",
    () => {
      const root = mkdtempSync(join(tmpdir(), "rye-git-fetch-run-"));
      try {
        const data = join(root, "data");
        const cfg = join(root, "config");
        mkdirSync(data);
        mkdirSync(cfg);
        // A clone one commit behind its remote, as if not fetched for a while.
        const repo = join(root, "work");
        git(root, ["clone", "-q", remote, repo]);
        git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
        git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        writeFileSync(
          join(cfg, "config.toml"),
          `llm_provider = ["ollama"]\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\nmodel = "scripted-local"\n\n[decision]\nprovider = "chat"\n\n[code_search]\nrepos = [{ name = "work", path = ${JSON.stringify(repo)} }]\n`,
        );
        const outFile = join(root, "result.json");
        const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "git-fetch-run.ts")], {
          cwd: join(import.meta.dir, ".."),
          env: {
            PATH: process.env.PATH ?? "",
            HOME: root,
            TMPDIR: process.env.TMPDIR ?? "",
            RYE_DATA_DIR: data,
            RYE_CONFIG_DIR: cfg,
            RYE_PII_KEYCHAIN: "0",
            RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
            NODE_ENV: "test",
            FETCH_OUT: outFile,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (proc.exitCode !== 0) throw new Error(`the fetch run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
        type Ev = { type: string; content?: string; question?: string; options?: string[] };
        const result = JSON.parse(readFileSync(outFile, "utf8")) as { turns: Ev[][]; failOpen: Ev[]; offeredWhenFresh: boolean[] };
        const [ask, allow, again, deny] = result.turns;

        // Fail open: git_branches_tool isn't offered (nothing loaded the git group: code_search_tool's
        // description only names it), yet the call runs, and the group is loaded for the rest of the turn.
        expect(result.offeredWhenFresh[0]).toBe(false);
        expect(result.failOpen.find((e) => e.type === "tool_result")?.content).toContain("\nChecked out: main.");
        expect(result.offeredWhenFresh.at(-1)).toBe(true);

        const prompt = ask.find((e) => e.type === "prompt")!;
        expect(prompt.question).toStartWith("Fetch work (from origin, last fetched ");
        expect(prompt.options).toEqual(["Allow once", "Deny"]);
        expect(ask.find((e) => e.type === "tool_result")?.content).toBe("[Awaiting the user's approval to fetch]");

        const fetched = allow.find((e) => e.type === "tool_result")?.content ?? "";
        expect(fetched).toContain("[work] Fetched origin.");
        expect(fetched).toContain("Upstream: origin/main, 0 ahead, 1 behind.");
        expect(allow.some((e) => e.type === "prompt")).toBe(false);

        // One approval is one fetch: the next asks again, and a no is passed on to the model.
        expect(again.some((e) => e.type === "prompt")).toBe(true);
        expect(deny.find((e) => e.type === "tool_result")?.content).toStartWith("The user said no to fetching.");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe("reading another ref without a checkout", () => {
  test("refs are checked: an option, a range, a path, one that doesn't exist", () => {
    expect(verifyRef(work, "origin/main")).toMatchObject({ ref: "origin/main", sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(verifyRef(work, "v1")).toMatchObject({ ref: "v1" });
    for (const bad of ["-x", "--output=/tmp/x", "main..feature/x", "main:src/orders.ts", "a b"]) {
      expect(verifyRef(work, bad)).toEqual({ error: expect.stringContaining("is not a branch, tag or commit name") });
    }
    expect(verifyRef(work, "no-such-branch")).toEqual({ error: "No branch, tag or commit 'no-such-branch' here. git_branches_tool lists the branches." });
  });

  test("read_code_tool at a ref: that commit's file, not the working tree", () => {
    expect(readCode({ path: "src/orders.ts", repo_name: "work" })).toContain("fee = 99; // uncommitted");
    const main = readCode({ path: "src/orders.ts", repo_name: "work", ref: "origin/main" });
    expect(main).toBe("[work@origin/main] src/orders.ts — all 2 lines\n  1: export const fee = 3; // main only\n  2: export function refundOrder() {}");
    // As a search at a ref prints a hit.
    expect(readCode({ path: "[work@v1] src/orders.ts:1" })).toContain("[work@v1] src/orders.ts — all 1 lines\n  1: export const fee = 1;");
    expect(readCode({ path: "src/develop.ts", repo_name: "work", ref: "origin/develop" })).toContain("wip = true");
    expect(readCode({ path: "src/develop.ts", repo_name: "work", ref: "origin/main" })).toContain("No file 'src/develop.ts' at origin/main");
    // The same rules as on disk: no secrets, nothing outside the repo, no folders.
    expect(readCode({ path: ".env", repo_name: "work", ref: "origin/main" })).toContain("credentials or secrets file");
    expect(readCode({ path: "../remote.git/config", repo_name: "work", ref: "origin/main" })).toContain("without '..'");
    expect(readCode({ path: "src", repo_name: "work", ref: "origin/main" })).toContain("That is a folder");
    expect(readCode({ path: "src/orders.ts", repo_name: "work", ref: "-p" })).toContain("is not a branch, tag or commit name");
    expect(readCode({ path: "src/orders.ts", repo_name: "work", ref: "gone" })).toContain("No branch, tag or commit 'gone'");
  });

  test("code_search_tool, symbol_search_tool and file_search_tool at a ref", () => {
    const onDisk = codeSearch({ pattern: "refundOrder", repo_name: "work" });
    expect(onDisk).toContain("No matches found");
    const main = codeSearch({ pattern: "refund\\w+", repo_name: "work", ref: "origin/main" });
    expect(main).toStartWith("From work origin/main (");
    expect(main).toContain("[work@origin/main] src/orders.ts:2\n  1: export const fee = 3; // main only\n  2: export function refundOrder() {}");
    // A repo without the ref is named, the others searched.
    const across = codeSearch({ pattern: "refundOrder", ref: "origin/main" });
    expect(across).toContain("[plain] No branch, tag or commit 'origin/main' here.");
    expect(across).toContain("[other@origin/main] src/orders.ts:2");
    expect(codeSearch({ pattern: "x", repo_name: "work", ref: "--all" })).toContain("is not a branch, tag or commit name");

    expect(symbolSearch({ symbol: "refundOrder", repo_name: "work", ref: "origin/main" })).toContain("[JS/TS function definition] work@origin/main:src/orders.ts:2");
    expect(symbolSearch({ symbol: "refundOrder", repo_name: "work" })).toContain("not found");

    const files = fileSearch({ pattern: "develop", repo_name: "work", ref: "origin/develop" });
    expect(files).toContain("[work@origin/develop] src/develop.ts");
    expect(fileSearch({ pattern: "develop", repo_name: "work", ref: "origin/main" })).toContain("No files matching 'develop'");
    expect(fileSearch({ pattern: "orders", repo_name: "work", ref: "origin/main", file_glob: "*.{py,js}" })).toContain("No files matching");
    expect(fileSearch({ pattern: "orders", repo_name: "work", ref: "origin/main", file_glob: "*.ts" })).toContain("src/orders.ts");
  });

  test("git_log_tool checks its branch the same way", async () => {
    expect(await gitLog({ repo_path: work, branch: "origin/main" })).toContain("Main: fee 3 and refunds");
    expect(await gitLog({ repo_path: work, branch: "no-such-branch" })).toBe("Git error: No branch, tag or commit 'no-such-branch' here. git_branches_tool lists the branches.");
    expect(await gitLog({ repo_path: work, branch: "-p" })).toBe("Git error: '-p' is not a branch or ref.");
    // A range is git's to check, as before.
    expect(await gitLog({ repo_path: work, branch: "origin/main..origin/feature/x" })).toContain("Feature: later 2");
  });
});
