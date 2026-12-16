/**
 * Git reads for the repos code search covers: which branch a checkout is on and how stale it is, and any branch,
 * tag or commit read without touching the working tree.
 *
 * Code search, read_code_tool and git_log_tool read a repo as it is checked out on disk: whatever branch that is,
 * fetched however long ago. The user had the agent investigate a branch that hadn't been fetched in a while, in a
 * project whose branches weren't laid out the usual way, and nothing said so. So:
 *
 * - `repoState` works out the checkout's branch (or a detached HEAD), the repo's default branch and how that was
 *   decided, the upstream and how far ahead or behind, when the remote was last fetched, and uncommitted changes.
 * - `checkoutNote` puts one line about it under the first code-search, read or git-log result for a repo in a
 *   chat, and only when something is notable (another branch than the default, a stale fetch, behind its
 *   upstream, a detached HEAD). Never in the system prompt: it changes between turns.
 * - `verifyRef`, `grepAtRef`, `filesAtRef` and `readAtRef` serve the tools' `ref` parameter from git's objects
 *   (`git grep <commit>`, `ls-tree`, `cat-file`), so another branch is read without a checkout.
 *
 * Everything here is read-only: git runs with Rye's hardened options (no hooks, fsmonitor, transport, credential
 * helpers or user-wide config: `HARDENED_GIT_CONFIG`), on a scrubbed environment with optional locks off, so even
 * `git status` doesn't write the index. The one write is `fetchRemote`, run only with the user's yes for that run
 * (the agent loop asks, through the same one-run approval as skill scripts).
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HARDENED_GIT_CONFIG, HARDENED_GIT_ENV } from "../code/types.js";

// ---------------------------------------------------------------------------
// Running git
// ---------------------------------------------------------------------------

/** A read taking longer than this is stopped (a huge repo's status, a grep over a large tree). */
const READ_TIMEOUT_MS = 20_000;
const READ_MAX_BYTES = 32 * 1024 * 1024;

export interface GitOut {
  ok: boolean;
  /** git's exit code (-1 when it couldn't start or was stopped). */
  code: number;
  stdout: string;
  stderr: string;
  /** stdout as bytes, for a file's contents. */
  bytes: Buffer;
  timedOut: boolean;
}

/** The scrubbed environment (as code/git.ts's): nothing of Rye's own `GIT_*`, C locale, no pager, no optional index writes. */
function readEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? homedir(),
    LC_ALL: "C",
    LANG: "C",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    ...HARDENED_GIT_ENV,
  };
}

/**
 * One read-only git command in `cwd`: fixed argv, no shell, the hardened options before the subcommand. Synchronous
 * like the code-search tools' ripgrep, with a time limit. stdio is explicit: Bun inherits stderr by default, and a
 * closed fd inherited from the server makes the spawn fail.
 */
export function gitRead(cwd: string, args: readonly string[], o: { timeoutMs?: number; maxBytes?: number } = {}): GitOut {
  try {
    const r = Bun.spawnSync(["git", ...HARDENED_GIT_CONFIG, ...args], {
      cwd,
      env: readEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: o.timeoutMs ?? READ_TIMEOUT_MS,
      maxBuffer: o.maxBytes ?? READ_MAX_BYTES,
    });
    const bytes = Buffer.from(r.stdout ?? new Uint8Array());
    const timedOut = r.exitedDueToTimeout === true;
    const code = r.exitCode ?? -1;
    return { ok: code === 0, code, stdout: bytes.toString("utf8"), stderr: Buffer.from(r.stderr ?? new Uint8Array()).toString("utf8"), bytes, timedOut };
  } catch (err) {
    return { ok: false, code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err), bytes: Buffer.alloc(0), timedOut: false };
  }
}

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

// ---------------------------------------------------------------------------
// Refs
// ---------------------------------------------------------------------------

export interface VerifiedRef {
  /** As the caller wrote it ("origin/main"). */
  ref: string;
  /** The commit it names. */
  sha: string;
  short: string;
}

/**
 * A branch, tag or commit to read instead of the checkout, checked with `git rev-parse --verify` and resolved to its
 * commit. Refused before git sees it: anything starting with "-" (git would read it as an option), whitespace or
 * control characters, ":" (an object path), and ranges.
 */
export function verifyRef(repoPath: string, ref: string): VerifiedRef | { error: string } {
  const r = String(ref ?? "").trim();
  if (!r) return { error: "Say which branch, tag or commit (ref)." };
  if (r.startsWith("-") || /[\s\x00-\x1f\x7f:]/.test(r) || r.includes("..") || r.length > 250) {
    return { error: `'${r.slice(0, 80)}' is not a branch, tag or commit name.` };
  }
  const out = gitRead(repoPath, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${r}^{commit}`]);
  const sha = firstLine(out.stdout);
  if (!out.ok || !/^[0-9a-f]{40,64}$/.test(sha)) return { error: `No branch, tag or commit '${r}' here. git_branches_tool lists the branches.` };
  return { ref: r, sha, short: sha.slice(0, 8) };
}

/** `[repo@origin/main]`: how a result read from a ref names where it came from (read_code_tool reads it back). */
export const refLabel = (repo: string, ref: string) => `[${repo}@${ref}]`;

// ---------------------------------------------------------------------------
// Reading at a ref
// ---------------------------------------------------------------------------

/** Plain globs ("*.ts", "*.{py,ts}", "src/*.go") as git pathspecs: braces expanded, since git's globs have none. */
export function globPathspecs(glob: string | undefined): string[] {
  const g = String(glob ?? "").trim();
  if (!g) return [];
  const brace = /\{([^{}]*)\}/.exec(g);
  if (!brace) return [g];
  return brace[1].split(",").flatMap((alt) => globPathspecs(`${g.slice(0, brace.index)}${alt.trim()}${g.slice(brace.index + brace[0].length)}`));
}

/** A glob as a test on a path, as ripgrep reads one: without a "/" it matches the file's name anywhere. */
export function globTest(glob: string | undefined): (path: string) => boolean {
  const specs = globPathspecs(glob);
  if (specs.length === 0) return () => true;
  const res = specs.map((s) => {
    const body = s
      .split("")
      .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c))
      .join("")
      .replace(/\[\^\/\]\*\[\^\/\]\*\//g, "(?:.*/)?");
    return { re: new RegExp(`^${body}$`), base: !s.includes("/") };
  });
  return (path) => res.some(({ re, base }) => re.test(base ? path.slice(path.lastIndexOf("/") + 1) : path));
}

export interface RefMatch {
  /** Path relative to the repo root. */
  file: string;
  lineNumber: number;
  lineText: string;
  /** The match and its context, numbered: "  12: text". */
  context: string[];
}

let pcre: boolean | null = null;

/**
 * Search the files of one commit (`git grep`), like the checkout search: at most one match per file, with context.
 * Perl-compatible patterns when git has them (as ripgrep's are), else extended ones with \d, \w, \s spelled out.
 */
export function grepAtRef(
  repoPath: string,
  ref: VerifiedRef,
  o: { pattern: string; glob?: string; caseSensitive?: boolean; contextLines?: number; maxResults: number },
): RefMatch[] | { error: string } {
  const ctx = Math.max(0, Math.min(10, Math.floor(o.contextLines ?? 2)));
  const run = (perl: boolean) =>
    gitRead(repoPath, [
      "grep", "-n", "--column", "--null", "-I", "--no-color", "--max-count=1", `-C${ctx}`,
      ...(o.caseSensitive ? [] : ["-i"]),
      perl ? "-P" : "-E",
      "-e", perl ? o.pattern : posixClasses(o.pattern),
      ref.sha, "--", ...globPathspecs(o.glob),
    ]);
  let out = run(pcre !== false);
  // Only a git built without PCRE ("cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE"), not a bad pattern.
  if (!out.ok && out.code !== 1 && pcre !== false && /not compiled with|USE_LIBPCRE/i.test(out.stderr)) {
    pcre = false;
    out = run(false);
  } else if (out.ok && pcre === null) pcre = true;
  if (out.timedOut) return { error: "git grep took too long; narrow it with file_glob or a more specific pattern." };
  if (!out.ok && out.code !== 1) return { error: `git grep failed: ${firstLine(out.stderr) || `exit ${out.code}`}` };

  const prefix = `${ref.sha}:`;
  const byFile = new Map<string, RefMatch>();
  const matches: RefMatch[] = [];
  for (const line of out.stdout.split("\n")) {
    if (!line || line === "--") continue;
    const parts = line.split("\0");
    if (parts.length < 3 || !parts[0].startsWith(prefix)) continue;
    const file = parts[0].slice(prefix.length);
    const lineNumber = Number(parts[1]);
    // A matching line carries its column; a context line doesn't (and text can't hold a NUL: -I skips binary files).
    const isMatch = parts.length >= 4;
    const text = isMatch ? parts.slice(3).join("\0") : parts.slice(2).join("\0");
    let m = byFile.get(file);
    if (!m) {
      if (matches.length >= o.maxResults) break;
      m = { file, lineNumber: 0, lineText: "", context: [] };
      byFile.set(file, m);
      matches.push(m);
    }
    if (isMatch && m.lineNumber === 0) {
      m.lineNumber = lineNumber;
      m.lineText = text;
    }
    m.context.push(`  ${lineNumber}: ${text}`);
  }
  return matches.filter((m) => m.lineNumber > 0);
}

/** \d, \w, \s for a POSIX extended pattern (tools/git.ts `posixRegex`, kept here so this module imports no tool). */
function posixClasses(pattern: string): string {
  return pattern
    .replace(/\\d/g, "[0-9]")
    .replace(/\\D/g, "[^0-9]")
    .replace(/\\w/g, "[A-Za-z0-9_]")
    .replace(/\\W/g, "[^A-Za-z0-9_]")
    .replace(/\\s/g, "[[:space:]]")
    .replace(/\\S/g, "[^[:space:]]");
}

/** Every file path in one commit. */
export function filesAtRef(repoPath: string, ref: VerifiedRef): string[] | { error: string } {
  const out = gitRead(repoPath, ["ls-tree", "-r", "--name-only", "-z", "--full-tree", ref.sha]);
  if (!out.ok) return { error: `git ls-tree failed: ${firstLine(out.stderr) || `exit ${out.code}`}` };
  return out.stdout.split("\0").filter(Boolean);
}

/** A path inside the repo as a tree path: relative, no "." or ".." parts, no empty parts. */
function treePath(rel: string): string | null {
  const parts = rel.replace(/^\.\/+/, "").split("/");
  if (rel.startsWith("/") || parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

export type RefRead = { text: string; size: number } | { missing: true } | { error: string };

/**
 * One file's text at a commit, by its tree entry (`ls-tree -l`, then `cat-file blob` of that object): never the
 * working tree, no filters or textconv. A link, a folder or a submodule is refused, as are binary files and files
 * over `maxBytes`. The caller refuses secret files and checks the ref.
 */
export function readAtRef(repoPath: string, ref: VerifiedRef, rel: string, maxBytes: number): RefRead {
  const path = treePath(rel);
  if (!path) return { error: "The path must be relative to the repo root, without '..'." };
  const entry = gitRead(repoPath, ["--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", ref.sha, "--", path]);
  if (!entry.ok) return { error: `git ls-tree failed: ${firstLine(entry.stderr) || `exit ${entry.code}`}` };
  const line = entry.stdout.split("\0").find((l) => l.endsWith(`\t${path}`));
  if (!line) return { missing: true };
  const m = /^(\d{6}) (\w+) ([0-9a-f]+)\s+(-|\d+)\t/.exec(line);
  if (!m) return { missing: true };
  const [, mode, type, oid, size] = m;
  if (type === "tree") return { error: "That is a folder; use file_search_tool to list what is in it." };
  if (type !== "blob") return { error: "That is a submodule, which this tool doesn't read." };
  if (mode === "120000") return { error: "That is a link in that commit, which this tool doesn't follow." };
  const bytes = Number(size);
  if (bytes > maxBytes) return { error: `It is ${bytes.toLocaleString("en-US")} bytes, too large to read here. Search inside it with code_search_tool instead.` };
  const blob = gitRead(repoPath, ["cat-file", "blob", oid], { maxBytes: maxBytes + 1 });
  if (!blob.ok) return { error: `git cat-file failed: ${firstLine(blob.stderr) || `exit ${blob.code}`}` };
  if (blob.bytes.subarray(0, 8192).includes(0)) return { error: "Refusing to read a binary file." };
  return { text: blob.bytes.toString("utf8"), size: bytes };
}

// ---------------------------------------------------------------------------
// The checkout's state
// ---------------------------------------------------------------------------

/** A fetch older than this is worth a word: the remote has likely moved on. */
export const STALE_FETCH_MS = 24 * 60 * 60 * 1000;
/** Branch names tried, in order, when the remote names no default (`origin/HEAD`). */
export const DEFAULT_BRANCH_GUESSES = ["main", "master", "develop"] as const;

export interface RepoState {
  /** The checked-out branch; null for a detached HEAD. */
  branch: string | null;
  /** HEAD's commit; null before the first commit. */
  sha: string | null;
  /** For a detached HEAD: branches and tags pointing at it. */
  pointsAt: string[];
  /** The remote used for the default branch and fetching: `origin`, else the first one; null without remotes. */
  remote: string | null;
  /** The default branch: its name, the ref to read it by (`origin/main`, else `main`), and how it was decided. */
  defaultBranch: { name: string; ref: string; how: string } | null;
  /** The checked-out branch's upstream; `gone` when it was deleted on the remote. */
  upstream: { name: string; ahead: number; behind: number; gone: boolean } | null;
  /** When the remote was last fetched (epoch ms), from FETCH_HEAD, else the remote-tracking refs' log (a clone). */
  fetchedAt: number | null;
  fetchedFrom: "FETCH_HEAD" | "ref log" | null;
}

export function repoState(repoPath: string): RepoState | { error: string } {
  const dirs = gitRead(repoPath, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (!dirs.ok) return { error: `'${repoPath}' is not a git repository${dirs.stderr ? ` (${firstLine(dirs.stderr)})` : ""}.` };
  const [gitDir, commonDir = gitDir] = dirs.stdout.trim().split("\n");

  const sym = gitRead(repoPath, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = sym.ok ? firstLine(sym.stdout) || null : null;
  const head = gitRead(repoPath, ["rev-parse", "-q", "--verify", "HEAD"]);
  const sha = head.ok ? firstLine(head.stdout) || null : null;
  let pointsAt: string[] = [];
  if (!branch && sha) {
    const at = gitRead(repoPath, ["for-each-ref", "--points-at", sha, "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags"]);
    pointsAt = at.stdout.split("\n").filter((n) => n && !n.endsWith("/HEAD")).slice(0, 5);
  }

  const remotes = gitRead(repoPath, ["remote"]).stdout.split("\n").filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : (remotes[0] ?? null);

  let defaultBranch: RepoState["defaultBranch"] = null;
  if (remote) {
    const rh = gitRead(repoPath, ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]);
    const name = firstLine(rh.stdout);
    if (rh.ok && name.startsWith(`${remote}/`)) defaultBranch = { name: name.slice(remote.length + 1), ref: name, how: `${remote}/HEAD` };
  }
  if (!defaultBranch) {
    const refs = DEFAULT_BRANCH_GUESSES.flatMap((n) => [`refs/heads/${n}`, ...(remote ? [`refs/remotes/${remote}/${n}`] : [])]);
    const have = new Set(gitRead(repoPath, ["for-each-ref", "--format=%(refname)", ...refs]).stdout.split("\n").filter(Boolean));
    for (const n of DEFAULT_BRANCH_GUESSES) {
      const viaRemote = remote && have.has(`refs/remotes/${remote}/${n}`);
      if (!viaRemote && !have.has(`refs/heads/${n}`)) continue;
      const why = remote ? `no ${remote}/HEAD` : "no remote";
      defaultBranch = { name: n, ref: viaRemote ? `${remote}/${n}` : n, how: `guessed: ${why}, and ${n} exists` };
      break;
    }
  }

  let upstream: RepoState["upstream"] = null;
  if (branch) {
    const up = gitRead(repoPath, ["for-each-ref", "--format=%(upstream:short)%00%(upstream:track,nobracket)", `refs/heads/${branch}`]);
    const [name = "", track = ""] = firstLine(up.stdout).split("\0");
    if (name) {
      const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
      const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
      upstream = { name, ahead, behind, gone: track.includes("gone") };
    }
  }

  let fetchedAt: number | null = null;
  let fetchedFrom: RepoState["fetchedFrom"] = null;
  for (const dir of new Set([gitDir, commonDir])) {
    const t = mtime(join(dir, "FETCH_HEAD"));
    if (t !== null && (fetchedAt === null || t > fetchedAt)) {
      fetchedAt = t;
      fetchedFrom = "FETCH_HEAD";
    }
  }
  if (fetchedAt === null && remote) {
    // A clone writes no FETCH_HEAD; its remote-tracking refs' log says when they last moved.
    const t = newestMtime(join(commonDir, "logs", "refs", "remotes", remote), 2_000);
    if (t !== null) {
      fetchedAt = t;
      fetchedFrom = "ref log";
    }
  }

  return { branch, sha, pointsAt, remote, defaultBranch, upstream, fetchedAt, fetchedFrom };
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function newestMtime(dir: string, budget: number): number | null {
  let newest: number | null = null;
  const stack = [dir];
  while (stack.length > 0 && budget-- > 0) {
    const d = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        const t = mtime(p);
        if (t !== null && (newest === null || t > newest)) newest = t;
      }
    }
  }
  return newest;
}

/** Files with uncommitted changes, untracked ones included (`git status`, which doesn't write the index here). */
export function uncommittedCount(repoPath: string): number | null {
  const out = gitRead(repoPath, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  if (!out.ok) return null;
  const items = out.stdout.split("\0");
  let n = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.length < 4) continue;
    n++;
    // A rename or copy is followed by its old path.
    if (item[0] === "R" || item[0] === "C") i++;
  }
  return n;
}

/** Commits `a` has that `b` lacks, and the other way round. */
export function aheadBehind(repoPath: string, a: string, b: string): { ahead: number; behind: number } | null {
  const out = gitRead(repoPath, ["rev-list", "--left-right", "--count", `${a}...${b}`, "--"]);
  const m = /^(\d+)\s+(\d+)/.exec(out.stdout.trim());
  return out.ok && m ? { ahead: Number(m[1]), behind: Number(m[2]) } : null;
}

/** "3 hours ago", "9 days ago". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d} days ago`;
  const mo = Math.round(d / 30);
  return mo < 24 ? `${mo} months ago` : `${Math.round(d / 365)} years ago`;
}

export const isStale = (st: RepoState, now = Date.now()) => st.remote !== null && (st.fetchedAt === null || now - st.fetchedAt > STALE_FETCH_MS);

/** "on feature/x", "detached at 1a2b3c4d (v1.2)", "on main (no commits yet)". */
export function headPhrase(st: RepoState): string {
  if (st.branch) return `on ${st.branch}${st.sha ? "" : " (no commits yet)"}`;
  return `detached at ${st.sha?.slice(0, 8) ?? "?"}${st.pointsAt.length > 0 ? ` (${st.pointsAt.join(", ")})` : ""}`;
}

export const fetchPhrase = (st: RepoState, now = Date.now()) =>
  !st.remote ? "no remote" : st.fetchedAt === null ? "never fetched" : `last fetched ${ago(st.fetchedAt, now)}`;

// ---------------------------------------------------------------------------
// The once-per-chat note
// ---------------------------------------------------------------------------

/**
 * The one line under a result about the checkout it came from, or null when nothing about it is notable: the
 * checkout is the default branch (or there is none to compare with), the remote was fetched within a day, the branch
 * isn't behind its upstream, and HEAD isn't detached.
 */
export function checkoutLine(name: string, st: RepoState, now = Date.now()): string | null {
  const def = st.defaultBranch;
  const offDefault = !st.branch || (def !== null && st.branch !== def.name);
  const behind = st.upstream ? st.upstream.behind > 0 || st.upstream.gone : false;
  const stale = isStale(st, now);
  if (!offDefault && !behind && !stale) return null;
  const parts = [`${headPhrase(st)}${def && offDefault ? ` (default ${def.name})` : ""}`, fetchPhrase(st, now)];
  if (st.upstream?.gone) parts.push(`its upstream ${st.upstream.name} is gone`);
  else if (st.upstream && st.upstream.behind > 0) {
    parts.push(`${st.upstream.ahead > 0 ? `${st.upstream.ahead} ahead and ` : ""}${st.upstream.behind} behind ${st.upstream.name}`);
  }
  const elsewhere = def && (offDefault || stale) ? `ref="${def.ref}" reads the default branch` : "ref= reads another branch";
  const advice = stale
    ? `Results come from this checkout and may be out of date: tell the user, and offer git_branches_tool fetch=true (it asks them first); ${elsewhere}.`
    : `Results come from this checkout; ${elsewhere}, git_branches_tool lists the rest.`;
  return `[${name}] ${parts.join(", ")}. ${advice}`;
}

/** Chats (by session) and the repos whose checkout note they have had. */
const noted = new Map<string, Set<string>>();
const NOTED_CHATS = 500;

/** Whether `sessionId` is yet to hear about `repoPath`'s checkout (and marks it heard). */
function firstTime(sessionId: string, repoPath: string): boolean {
  let seen = noted.get(sessionId);
  if (!seen) {
    if (noted.size >= NOTED_CHATS) noted.delete(noted.keys().next().value as string);
    seen = new Set();
    noted.set(sessionId, seen);
  }
  if (seen.has(repoPath)) return false;
  seen.add(repoPath);
  return true;
}

export function resetCheckoutNotesForTests(): void {
  noted.clear();
}

/**
 * The checkout notes for a result that read these repos' working trees, each repo once per chat; "" when there is
 * nothing new to say. A call without a chat (no session) gets none. A repo whose state can't be read is skipped.
 */
export function checkoutNotes(sessionId: string | undefined, repos: ReadonlyArray<{ name: string; path: string }>, now = Date.now()): string {
  if (!sessionId) return "";
  const lines: string[] = [];
  for (const repo of repos.slice(0, 8)) {
    if (!firstTime(sessionId, repo.path)) continue;
    const st = repoState(repo.path);
    if ("error" in st) continue;
    const line = checkoutLine(repo.name, st, now);
    if (line) lines.push(line);
  }
  return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

// ---------------------------------------------------------------------------
// Fetching (only with the user's yes)
// ---------------------------------------------------------------------------

const FETCH_TIMEOUT_MS = 90_000;

/**
 * `git fetch <remote>` in the user's repo, as they would run it (their credentials and ssh), but with no hooks,
 * submodules, gc or maintenance, and never a prompt: a password or passphrase it would ask for fails it instead.
 * Writes the remote-tracking refs, FETCH_HEAD and objects; never a local branch or the working tree.
 * The caller has the user's approval for this run.
 */
export async function fetchRemote(repoPath: string, remote: string): Promise<{ ok: true } | { error: string }> {
  if (!remote || remote.startsWith("-") || /[\s\x00-\x1f]/.test(remote)) return { error: `'${remote}' is not a remote.` };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  // ssh mustn't ask for a passphrase on the terminal Rye was started from; a key in the agent still works.
  const sshConfigured = gitRead(repoPath, ["config", "--get", "core.sshCommand"]).ok || process.env.GIT_SSH_COMMAND || process.env.GIT_SSH;
  if (!sshConfigured) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  else if (process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = process.env.GIT_SSH_COMMAND;
  const proc = Bun.spawn(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "fetch.recurseSubmodules=false",
      "fetch", "--quiet", "--no-recurse-submodules", "--end-of-options", remote],
    { cwd: repoPath, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const timer = setTimeout(() => proc.kill("SIGKILL"), FETCH_TIMEOUT_MS);
  try {
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) return { error: `git fetch ${remote} failed: ${stderr.trim().split("\n").slice(-2).join(" ") || `exit ${code}`}` };
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}
