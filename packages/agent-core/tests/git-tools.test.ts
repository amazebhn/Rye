import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitLog } from "../src/tools/git.js";

let repo: string;
const git = (args: string[], date?: string, author = "Ada <ada@example.com>") =>
  execFileSync("git", args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: author.split(" <")[0],
      GIT_AUTHOR_EMAIL: author.split("<")[1].replace(">", ""),
      GIT_COMMITTER_NAME: "Rye Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
    stdio: "pipe",
  });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "rye-git-tools-test-"));
  git(["init", "-q", "-b", "main"]);
  const commit = (file: string, message: string, date: string, author?: string) => {
    writeFileSync(join(repo, file), `${message}\n`);
    git(["add", file]);
    git(["commit", "-q", "-m", message], date, author);
  };
  commit("a.txt", "Add the importer", "2026-01-05T10:00:00");
  commit("b.txt", "RYE-12 fix date parsing", "2026-02-10T10:00:00", "Grace <grace@example.com>");
  commit("a.txt", "Speed up the importer", "2026-03-15T10:00:00");
  commit("c.txt", "RYE-31 add retries", "2026-04-20T10:00:00", "Grace <grace@example.com>");
  commit("a.txt", "Importer handles empty files", "2026-05-25T10:00:00");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const subjects = (out: string) => out.split("\n").filter((l) => /^[0-9a-f]{7,} /.test(l)).map((l) => l.replace(/^.*?: /, ""));

describe("git_log_tool", () => {
  test("one line per commit, newest first", async () => {
    const out = await gitLog({ repo_path: repo });
    expect(subjects(out)).toEqual(["Importer handles empty files", "RYE-31 add retries", "Speed up the importer", "RYE-12 fix date parsing", "Add the importer"]);
    expect(out).toMatch(/[0-9a-f]{7,} 2026-05-25 10:00 Ada: Importer handles empty files/);
    expect(out).not.toContain("more commits exist");
  });

  test("narrowing: a path, an author, words in the message, dates", async () => {
    expect(subjects(await gitLog({ repo_path: repo, file_path: "a.txt" }))).toEqual(["Importer handles empty files", "Speed up the importer", "Add the importer"]);
    expect(subjects(await gitLog({ repo_path: repo, author: "Grace" }))).toEqual(["RYE-31 add retries", "RYE-12 fix date parsing"]);
    expect(subjects(await gitLog({ repo_path: repo, grep: "rye-12" }))).toEqual(["RYE-12 fix date parsing"]);
    expect(subjects(await gitLog({ repo_path: repo, since: "2026-03-01", until: "2026-05-01" }))).toEqual(["RYE-31 add retries", "Speed up the importer"]);
    expect(await gitLog({ repo_path: repo, grep: "nothing like this" })).toContain("No commits found.");
  });

  test("diff_grep searches the changes themselves: the commits that added or removed a matching line", async () => {
    // Each commit rewrites its file to its own subject, so a line is added by one commit and removed by the next
    // one that touches the file. "RYE-12" is in a message too, but only b.txt's content ever held it.
    expect(subjects(await gitLog({ repo_path: repo, diff_grep: "Speed up" }))).toEqual(["Importer handles empty files", "Speed up the importer"]);
    expect(subjects(await gitLog({ repo_path: repo, diff_grep: "RYE-\\d+ fix" }))).toEqual(["RYE-12 fix date parsing"]);
    // Case-sensitive, as code is.
    expect(await gitLog({ repo_path: repo, diff_grep: "speed up" })).toContain("No commits found.");
    // Combined with a path.
    expect(subjects(await gitLog({ repo_path: repo, diff_grep: "importer", file_path: "a.txt" }))).toEqual(["Importer handles empty files", "Speed up the importer", "Add the importer"]);
    expect(await gitLog({ repo_path: repo, diff_grep: "retries" })).toContain("changing lines matching /retries/");
  });

  test("paging says there is more and where to carry on", async () => {
    const first = await gitLog({ repo_path: repo, max_commits: 2 });
    expect(subjects(first)).toEqual(["Importer handles empty files", "RYE-31 add retries"]);
    expect(first).toContain("call again with skip=2");
    const rest = await gitLog({ repo_path: repo, max_commits: 2, skip: 4 });
    expect(subjects(rest)).toEqual(["Add the importer"]);
    expect(rest).not.toContain("more commits exist");
    expect(await gitLog({ repo_path: repo, skip: 50 })).toContain("No more commits after the first 50.");
  });

  test("show_files lists what each commit touched", async () => {
    const out = await gitLog({ repo_path: repo, max_commits: 2, show_files: true });
    expect(out).toContain("    M\ta.txt");
    expect(out).toContain("    A\tc.txt");
  });

  test("a ref that looks like an option is refused, and nothing is written", async () => {
    const target = join(repo, "leak.txt");
    const out = await gitLog({ repo_path: repo, branch: `--output=${target}` });
    expect(out).toContain("is not a branch or ref");
    expect(existsSync(target)).toBe(false);
  });
});
