/**
 * Git tools — git log and git blame via simple-git.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import simpleGit from "simple-git";
import { basename } from "node:path";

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
      branch: Type.Optional(Type.String({ description: "Branch or ref to start from (default HEAD)." })),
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
];
