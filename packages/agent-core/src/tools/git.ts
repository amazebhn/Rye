/**
 * Git tools — git log and git blame via simple-git.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import simpleGit from "simple-git";
import { basename, isAbsolute, resolve } from "node:path";
import { spendScriptApprovalToken, type ScriptApprovalToken } from "../skill/script-approval.js";
import { checkoutReposOf, discoverRepos } from "./code-search.js";
import {
  aheadBehind,
  ago,
  checkoutNotes,
  fetchPhrase,
  fetchRemote,
  gitRead,
  headPhrase,
  isStale,
  repoState,
  uncommittedCount,
  verifyRef,
  DEFAULT_BRANCH_GUESSES,
  type RepoState,
} from "./git-repo.js";

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

/**
 * git matches -G with POSIX extended regular expressions, which have no \d, \w or \s: a pattern written the
 * usual way ("RYE-\d+") would silently match nothing. The common shorthands are spelled out for it.
 */
export function posixRegex(pattern: string): string {
  return pattern
    .replace(/\\d/g, "[0-9]")
    .replace(/\\D/g, "[^0-9]")
    .replace(/\\w/g, "[A-Za-z0-9_]")
    .replace(/\\W/g, "[^A-Za-z0-9_]")
    .replace(/\\s/g, "[[:space:]]")
    .replace(/\\S/g, "[^[:space:]]");
}

/**
 * One line per commit, and ways to ask for fewer of them (a date range, an author, words in the message,
 * a path) rather than a long history to read through: the narrower the question, the less there is to cut.
 * `show_files` adds the files each commit touched, which usually answers "what changed" without a diff.
 */
export async function gitLog(args: {
  repo_path: string;
  file_path?: string;
  max_commits?: number;
  branch?: string;
  since?: string;
  until?: string;
  author?: string;
  grep?: string;
  diff_grep?: string;
  skip?: number;
  show_files?: boolean;
}): Promise<string> {
  const { repo_path, file_path, max_commits = 20, branch = "HEAD", since, until, author, grep, diff_grep, show_files = false } = args;
  const limit = Math.max(1, Math.min(Math.floor(Number(max_commits)) || 20, 100));
  const skip = Math.max(0, Math.floor(Number(args.skip)) || 0);
  // Everything goes to git as separate arguments, never through a shell; a ref that looks like an option
  // ("--output=…") would still be read as one, so it is refused.
  if (branch.startsWith("-")) return `Git error: '${branch}' is not a branch or ref.`;

  try {
    const git = simpleGit(repo_path);

    // Verify it's a valid repo
    const isRepo = await git.checkIsRepo();
    if (!isRepo) return `'${repo_path}' is not a git repository.`;
    // A branch, tag or commit other than HEAD must exist (a range, "main..feature", is git's to check).
    if (branch !== "HEAD" && !branch.includes("..")) {
      const at = verifyRef(repo_path, branch);
      if ("error" in at) return `Git error: ${at.error}`;
    }

    const options = [
      "log",
      // One more than asked for, to know whether there are more.
      `--max-count=${limit + 1}`,
      `--skip=${skip}`,
      "--date=format:%Y-%m-%d %H:%M",
      "--pretty=format:%x1e%h %ad %an: %s",
      ...(since ? [`--since=${since}`] : []),
      ...(until ? [`--until=${until}`] : []),
      ...(author ? [`--author=${author}`] : []),
      ...(grep ? [`--grep=${grep}`, "--regexp-ignore-case"] : []),
      // Search the changes themselves, like a code search over history: only commits whose diff adds or
      // removes a line matching the regular expression (git's -G).
      ...(diff_grep ? [`-G${posixRegex(diff_grep)}`] : []),
      ...(show_files ? ["--name-status"] : []),
      branch,
      ...(file_path ? ["--", file_path] : []),
    ];
    const raw = await git.raw(options);
    const commits = raw.split("\x1e").map((c) => c.trim()).filter(Boolean);

    const asked = [
      file_path,
      since && `since ${since}`,
      until && `until ${until}`,
      author && `by ${author}`,
      grep && `mentioning "${grep}"`,
      diff_grep && `changing lines matching /${diff_grep}/`,
    ].filter(Boolean);
    const header = `Git log for ${basename(repo_path)}${asked.length > 0 ? ` — ${asked.join(", ")}` : ""}`;
    if (commits.length === 0) return skip > 0 ? `${header}\nNo more commits after the first ${skip}.` : `${header}\nNo commits found.`;

    const page = commits.slice(0, limit).map((commit) => {
      const [first, ...files] = commit.split("\n");
      // A long subject is trimmed; the changed files (status, tab, path) follow indented.
      const line = first.length > 160 ? `${first.slice(0, 160)}…` : first;
      return [line, ...files.filter(Boolean).map((f) => `    ${f}`)].join("\n");
    });
    const more = commits.length > limit ? `\n(more commits exist — call again with skip=${skip + limit}, or narrow with since, until, author, grep, diff_grep or file_path)` : "";

    return `${header}\n${page.join("\n")}${more}`;
  } catch (err) {
    return `Git error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function gitBlame(args: {
  repo_path: string;
  file_path: string;
  start_line?: number;
  end_line?: number;
}): Promise<string> {
  const { repo_path, file_path, start_line, end_line } = args;

  try {
    const git = simpleGit(repo_path);
    const isRepo = await git.checkIsRepo();
    if (!isRepo) return `'${repo_path}' is not a git repository.`;

    // Build blame args — -p gives porcelain format we can parse
    const blameArgs = ["blame", "--porcelain"];
    if (start_line !== undefined && end_line !== undefined) {
      blameArgs.push(`-L${start_line},${end_line}`);
    } else if (start_line !== undefined) {
      blameArgs.push(`-L${start_line},+50`);
    }
    blameArgs.push("HEAD", "--", file_path);

    const raw = await git.raw(blameArgs);
    const lines = raw.split("\n");

    // Porcelain format: commit hash lines followed by "filename ..." then "	<content>"
    const commitInfo: Record<string, { author: string; date: string }> = {};
    const blameLines: Array<{ hash: string; lineNum: number; content: string }> = [];

    let currentHash = "";
    let currentLineNum = 0;

    for (const line of lines) {
      // Line starting with 40-char hex = commit header
      const commitHeader = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
      if (commitHeader) {
        currentHash = commitHeader[1];
        currentLineNum = parseInt(commitHeader[2], 10);
        continue;
      }
      if (line.startsWith("author ")) {
        if (!commitInfo[currentHash]) commitInfo[currentHash] = { author: "", date: "" };
        commitInfo[currentHash].author = line.slice(7);
        continue;
      }
      if (line.startsWith("author-time ")) {
        if (!commitInfo[currentHash]) commitInfo[currentHash] = { author: "", date: "" };
        const ts = parseInt(line.slice(12), 10);
        const d = new Date(ts * 1000);
        commitInfo[currentHash].date = d.toISOString().slice(0, 10);
        continue;
      }
      // Content line starts with a tab
      if (line.startsWith("\t") && currentHash) {
        blameLines.push({
          hash: currentHash,
          lineNum: currentLineNum,
          content: line.slice(1),
        });
      }
    }

    if (blameLines.length === 0) return `No blame data for ${file_path}`;

    const output = blameLines.map((bl) => {
      const info = commitInfo[bl.hash] ?? { author: "Unknown", date: "????-??-??" };
      const author = info.author.slice(0, 15).padEnd(15);
      return `${String(bl.lineNum).padStart(4)} | ${bl.hash.slice(0, 8)} ${info.date} ${author} | ${bl.content}`;
    });

    return `Blame: ${file_path}\n` + output.join("\n");
  } catch (err) {
    return `Git blame error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ---------------------------------------------------------------------------
// Branches: what is checked out, how stale it is, and what else there is
// ---------------------------------------------------------------------------

export const GIT_BRANCHES_TOOL_NAME = "git_branches_tool";

interface RepoRef {
  name: string;
  path: string;
}

export interface GitBranchesArgs {
  repo?: string;
  pattern?: string;
  where?: "local" | "remote" | "all";
  limit?: number;
  offset?: number;
  fetch?: boolean;
}

/** The repos a call names: a configured repo by name, any repo by absolute path, or (none named) every configured one. */
function reposNamed(repo: string | undefined): RepoRef[] | { error: string } {
  const all = discoverRepos();
  const r = String(repo ?? "").trim();
  if (!r) return all.length > 0 ? all : { error: "No repositories configured. Add [[repos]] entries (name, path) to config.toml." };
  const named = all.filter((x) => x.name === r);
  if (named.length > 0) return named;
  if (isAbsolute(r)) {
    const p = resolve(r);
    return [all.find((x) => resolve(x.path) === p) ?? { name: basename(p), path: p }];
  }
  return { error: `No repo '${r}'.${all.length > 0 ? ` Configured: ${all.map((x) => x.name).join(", ")}.` : ""}` };
}

/** What the agent loop asks the user before a fetch (git_branches_tool fetch=true), and the run's fingerprint. */
export function planGitFetch(args: Record<string, unknown>): { fingerprint: string; question: string } | { error: string } {
  const repos = reposNamed(typeof args.repo === "string" ? args.repo : undefined);
  if ("error" in repos) return repos;
  const targets: string[] = [];
  const paths: string[] = [];
  for (const repo of repos) {
    const st = repoState(repo.path);
    if ("error" in st || !st.remote) continue;
    targets.push(`${repo.name} (from ${st.remote}, ${fetchPhrase(st)})`);
    paths.push(`${resolve(repo.path)}\0${st.remote}`);
  }
  if (paths.length === 0) return { error: "Nothing to fetch: no remote is set up for that repo." };
  return {
    fingerprint: `git-fetch:${paths.sort().join("\n")}`,
    question:
      `Fetch ${targets.join(", ")}? This downloads what the remote has now and updates its remote-tracking branches (origin/…). ` +
      "Your branches, files and uncommitted changes aren't touched.",
  };
}

const day = (unix: number) => {
  const d = new Date(unix * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

interface BranchRow {
  name: string;
  remote: boolean;
  when: number;
  sha: string;
  track: string;
  subject: string;
}

function branchRows(repoPath: string): BranchRow[] {
  const out = gitRead(repoPath, [
    "for-each-ref", "--sort=-committerdate",
    "--format=%(refname)%00%(symref)%00%(committerdate:unix)%00%(objectname:short=8)%00%(upstream:track,nobracket)%00%(subject)",
    "refs/heads", "refs/remotes",
  ]);
  const rows: BranchRow[] = [];
  for (const line of out.stdout.split("\n")) {
    const [ref = "", symref = "", when = "0", sha = "", track = "", ...subject] = line.split("\0");
    // origin/HEAD is a pointer to the default branch, not a branch.
    if (!ref || symref) continue;
    const remote = ref.startsWith("refs/remotes/");
    rows.push({ name: ref.replace(/^refs\/(heads|remotes)\//, ""), remote, when: Number(when), sha, track, subject: subject.join(" ") });
  }
  return rows;
}

/** A name filter: a glob when it has "*", else words anywhere in the name; case doesn't matter. */
function nameTest(pattern: string | undefined): (name: string) => boolean {
  const p = String(pattern ?? "").trim().toLowerCase();
  if (!p) return () => true;
  if (p.includes("*")) {
    const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return (name) => re.test(name.toLowerCase());
  }
  return (name) => name.toLowerCase().includes(p);
}

function stateLines(repo: RepoRef, st: RepoState, now: number): string[] {
  const lines = [`[${repo.name}] ${repo.path}`];
  lines.push(
    st.branch
      ? `Checked out: ${st.branch}${st.sha ? "" : " (no commits yet)"}. Code search, read_code_tool and git_log_tool read this checkout unless given ref.`
      : `Checked out: nothing, HEAD is ${headPhrase(st)}. Code search and read_code_tool read that commit's files unless given ref.`,
  );
  const def = st.defaultBranch;
  lines.push(
    def
      ? `Default branch: ${def.name}${def.ref !== def.name ? ` (${def.ref})` : ""}, ${def.how.startsWith("guessed") ? def.how : `from ${def.how}`}.`
      : `Default branch: unknown (no ${st.remote ?? "remote"}/HEAD, and none of ${DEFAULT_BRANCH_GUESSES.join(", ")} exists).`,
  );
  if (st.branch && st.sha) {
    const up = st.upstream;
    lines.push(
      !up
        ? "Upstream: none."
        : up.gone
          ? `Upstream: ${up.name}, gone from the remote.`
          : `Upstream: ${up.name}, ${up.ahead === 0 && up.behind === 0 ? "even with it" : `${up.ahead} ahead, ${up.behind} behind`}.`,
    );
  }
  if (def && st.sha && st.branch !== def.name) {
    const vs = aheadBehind(repo.path, "HEAD", def.ref);
    if (vs) lines.push(`Against ${def.ref}: ${vs.ahead} ahead, ${vs.behind} behind.`);
  }
  if (!st.remote) lines.push("Last fetched: no remote.");
  else if (st.fetchedAt === null) lines.push(`Last fetched: never (from ${st.remote}).`);
  else {
    const t = new Date(st.fetchedAt);
    const stamp = `${day(st.fetchedAt / 1000)} ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    lines.push(`Last fetched: ${stamp}, ${ago(st.fetchedAt, now)} (from ${st.remote}; ${st.fetchedFrom === "FETCH_HEAD" ? "FETCH_HEAD" : "remote-tracking ref log, no FETCH_HEAD"})${isStale(st, now) ? ", so remote branches may be out of date" : ""}.`);
  }
  const dirty = uncommittedCount(repo.path);
  if (dirty !== null) lines.push(`Uncommitted changes: ${dirty === 0 ? "none" : `${dirty} file${dirty === 1 ? "" : "s"}`}.`);
  return lines;
}

/**
 * git_branches_tool: for each repo named (or every configured one), the checkout's branch or detached HEAD, the
 * default branch and how it was decided, the upstream and how far ahead or behind, when the remote was last fetched,
 * uncommitted changes, then branches newest first, filtered and paged. Read-only: nothing is written to the repo,
 * unless `fetch` is set, which runs `git fetch` only with the user's yes for this run (the agent loop asks; the
 * token proves it).
 */
export async function gitBranches(args: GitBranchesArgs, approval?: ScriptApprovalToken, now = Date.now()): Promise<string> {
  const repos = reposNamed(args.repo);
  if ("error" in repos) return repos.error;
  const where = args.where === "local" || args.where === "remote" ? args.where : "all";
  const several = repos.length > 1;
  const limit = Math.max(1, Math.min(Math.floor(Number(args.limit)) || (several ? 5 : 20), 100));
  const offset = Math.max(0, Math.floor(Number(args.offset)) || 0);
  const test = nameTest(args.pattern);

  const head: string[] = [];
  if (args.fetch === true) {
    const plan = planGitFetch(args as Record<string, unknown>);
    if ("error" in plan) return plan.error;
    if (!spendScriptApprovalToken(approval, plan.fingerprint)) {
      return "Fetching needs the user's yes, which is asked in the main chat. Carry on without it and tell the user the checkout may be out of date, or ask them to fetch.";
    }
    for (const repo of repos) {
      const st = repoState(repo.path);
      if ("error" in st || !st.remote) continue;
      const done = await fetchRemote(repo.path, st.remote);
      head.push("error" in done ? `[${repo.name}] ${done.error}` : `[${repo.name}] Fetched ${st.remote}.`);
    }
  }

  const sections: string[] = [];
  for (const repo of repos.slice(0, 20)) {
    const st = repoState(repo.path);
    if ("error" in st) {
      sections.push(`[${repo.name}] ${st.error}`);
      continue;
    }
    const lines = stateLines(repo, st, now);
    const rows = branchRows(repo.path).filter((r) => (where === "all" || (where === "remote") === r.remote) && test(r.name));
    const page = rows.slice(offset, offset + limit);
    const kind = where === "all" ? "local and remote" : where;
    const filtered = args.pattern ? `, matching "${args.pattern}"` : "";
    if (page.length === 0) {
      lines.push(rows.length === 0 ? `No ${kind} branches${filtered}.` : `No more ${kind} branches${filtered} after the first ${offset}.`);
    } else {
      lines.push(`Branches, newest commit first (${kind}${filtered}; ${offset + 1}–${offset + page.length} of ${rows.length}):`);
      const width = Math.min(40, Math.max(...page.map((r) => r.name.length)));
      for (const r of page) {
        const current = !r.remote && r.name === st.branch ? "*" : " ";
        const subject = r.subject.length > 90 ? `${r.subject.slice(0, 90)}…` : r.subject;
        lines.push(`  ${current} ${r.name.padEnd(width)}  ${day(r.when)}  ${r.sha}  ${subject}${r.track ? `  [${r.track}]` : ""}`);
      }
      const more = rows.length - offset - page.length;
      if (more > 0) lines.push(`(${more} more — call again with offset=${offset + page.length}${several ? " and repo" : ""}, or narrow with pattern or where)`);
    }
    sections.push(lines.join("\n"));
  }
  if (repos.length > 20) sections.push(`(${repos.length - 20} more repos — name one with repo)`);
  return [...head, ...sections].join("\n\n");
}

/** The repo a git_log_tool or git_blame_tool call read: a configured one when its path is, else the path itself. */
function repoAtPath(path: unknown): RepoRef[] {
  if (typeof path !== "string" || !path.trim()) return [];
  const p = resolve(path.trim());
  return [discoverRepos().find((r) => resolve(r.path) === p) ?? { name: basename(p), path: p }];
}

/** Tools whose results come from a repo's working tree (or its HEAD), and so get the checkout note. */
const CHECKOUT_TOOLS = new Set(["code_search_tool", "symbol_search_tool", "file_search_tool", "read_code_tool", "stack_trace_tool", "log_to_source_tool"]);

/**
 * The checkout note for a tool result (tools/git-repo.ts `checkoutNotes`): one line per repo, once per chat, when
 * the checkout it read is notable. "" for other tools, for a call that read a ref, and outside a chat.
 */
export function checkoutNoteFor(name: string, args: Record<string, unknown>, result: string, sessionId: string | undefined): string {
  if (!sessionId) return "";
  if (CHECKOUT_TOOLS.has(name)) return checkoutNotes(sessionId, checkoutReposOf(args, result));
  if (name === "git_blame_tool") return checkoutNotes(sessionId, repoAtPath(args.repo_path));
  if (name === "git_log_tool") {
    const branch = typeof args.branch === "string" ? args.branch.trim() : "";
    return branch && branch !== "HEAD" ? "" : checkoutNotes(sessionId, repoAtPath(args.repo_path));
  }
  return "";
}

// ---------------------------------------------------------------------------
// Tool definitions (pi-ai format)
// ---------------------------------------------------------------------------

export const gitTools: Tool[] = [
  {
    name: "git_log_tool",
    description:
      "Show git commit history for a repository or a file: one line per commit (hash, date, author, subject), newest first. " +
      "Useful for finding when a change was introduced and who made it. Ask for what you need rather than a long history: " +
      "narrow with file_path, since/until, author, grep (the message) or diff_grep (the code that changed), and page with skip.",
    parameters: Type.Object({
      repo_path: Type.String({ description: "Absolute path to the local git repository." }),
      file_path: Type.Optional(
        Type.String({ description: "File or directory path relative to repo root: only commits that touched it." })
      ),
      max_commits: Type.Optional(
        Type.Integer({ description: "Maximum commits to return (default 20, max 100).", maximum: 100 })
      ),
      branch: Type.Optional(Type.String({ description: "Branch, tag or commit to start from (default HEAD, the checkout), e.g. origin/main." })),
      since: Type.Optional(Type.String({ description: "Only commits after this: a date ('2026-11-01') or a span ('2 weeks ago')." })),
      until: Type.Optional(Type.String({ description: "Only commits before this: a date or a span." })),
      author: Type.Optional(Type.String({ description: "Only commits whose author name or email matches this." })),
      grep: Type.Optional(Type.String({ description: "Only commits whose message matches this (case-insensitive), e.g. a ticket id or a word." })),
      diff_grep: Type.Optional(
        Type.String({
          description:
            "Only commits whose changes add or remove a line matching this regular expression (case-sensitive): a code search over history, " +
            "e.g. a function name or a config key, to find when it was introduced, changed or removed. Slow on a long history: combine it with file_path or since.",
        }),
      ),
      skip: Type.Optional(Type.Integer({ description: "Commits to skip, to page through a longer history.", minimum: 0 })),
      show_files: Type.Optional(Type.Boolean({ description: "Also list the files each commit added (A), modified (M) or deleted (D)." })),
    }),
  },
  {
    name: "git_blame_tool",
    description:
      "Show git blame for a file, showing which commit last modified each line. Useful for identifying who introduced specific code. " +
      "Give start_line and end_line for the part you care about: a whole large file is long, and only its beginning and end come back.",
    parameters: Type.Object({
      repo_path: Type.String({ description: "Absolute path to the local git repository." }),
      file_path: Type.String({ description: "File path relative to the repo root." }),
      start_line: Type.Optional(Type.Integer({ description: "Start line number (optional)." })),
      end_line: Type.Optional(Type.Integer({ description: "End line number (optional)." })),
    }),
  },
  {
    name: GIT_BRANCHES_TOOL_NAME,
    description:
      "A repo's branches: what is checked out (what code search reads), the default branch, upstream ahead/behind, when last fetched, " +
      "uncommitted changes, then branches newest first. Check it before investigating code that may be on another branch or stale.",
    parameters: Type.Object({
      repo: Type.Optional(Type.String({ description: "Repo name or absolute path (omit for every configured repo)." })),
      pattern: Type.Optional(Type.String({ description: "Only branches whose name contains this (or matches a * glob)." })),
      where: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote"), Type.Literal("all")])),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Branches per repo (default 20; 5 when listing every repo)." })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      fetch: Type.Optional(Type.Boolean({ description: "git fetch first. Asks the user; use when the fetch is stale and it matters." })),
    }),
  },
];
