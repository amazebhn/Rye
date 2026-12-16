/**
 * A code session's gist for a chat that tags it (agent/references.ts `codeChatNote`): which files the engine edited
 * and what its last reply said, read from the session's event log alone. No git, no engine: it must be cheap and
 * synchronous, since the reference note is built while the turn starts. The real diff is `code_session_status_tool`'s.
 */

import type { CodeLogEntry } from "./types.js";

/** A file the engine's edit calls touched, with the lines those calls added and removed (unknown for ACP edits). */
export interface CodeGistFile {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface CodeLogGist {
  /** Files in the order first edited. */
  files: CodeGistFile[];
  /** The text of the last turn's final step, as the engine wrote it (empty when it wrote none). */
  reply: string;
  /** A turn is open in the log (a run is going, or a restart cut it off and `recover` hasn't closed it yet). */
  open: boolean;
  /** How the last closed turn ended, when it didn't end normally. */
  ended?: "error" | "interrupted" | "stopped";
}

/** A tagged code session as the references read it (`CodeRunner.gistForChat`). */
export interface CodeChatGist extends CodeLogGist {
  id: string;
  /** `claude`, `acp:copilot`… */
  engine: string;
  repo: string;
  branch: string;
  base: string;
  /** "running", "needs_approval", "ready", "idle", "error"… (`CodeActivity`), or "archived". */
  state: string;
  /** User turns so far. */
  turns: number;
  /** Everything changed against the base, when the runner has worked it out since it started (no git is run here). */
  stat?: { files: number; additions: number; deletions: number };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A path as the user knows it: relative to the session's clone (`<…>/<session id>/repo/`). */
export function clonePath(path: string, repoDir = ""): string {
  if (!path) return path;
  const roots = repoDir ? [repoDir, `/private${repoDir}`, repoDir.replace(/^\/private(?=\/)/, "")] : [];
  for (const root of roots) {
    const base = root.replace(/\/+$/, "");
    if (path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  }
  const m = /\/cs_[0-9a-zA-Z]+\/repo\/(.+)$/.exec(path);
  return m ? m[1] : path;
}

function lineCount(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** Lines an old → new replacement removed and added (what both share at the start and end doesn't count). */
function replaced(oldText: string, newText: string): { additions: number; deletions: number } {
  const a = lineCount(oldText);
  const b = lineCount(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { additions: b.length - head - tail, deletions: a.length - head - tail };
}

/** What one edit call changed, by its own arguments; null for a call that isn't an edit. */
function editOf(name: string, args: Record<string, unknown>): { path: string; additions?: number; deletions?: number } | null {
  const path = str(args.file_path) || str(args.notebook_path) || str(args.path);
  if (!path) return null;
  if (name === "Write") return typeof args.content === "string" ? { path, ...replaced("", args.content) } : { path };
  if (name === "Edit") {
    // An ACP engine's edits carry no text (code/engines/acp.ts `acpToolView`): the file only.
    return typeof args.old_string === "string" || typeof args.new_string === "string" ? { path, ...replaced(str(args.old_string), str(args.new_string)) } : { path };
  }
  if (name === "MultiEdit") {
    if (!Array.isArray(args.edits)) return { path };
    let additions = 0;
    let deletions = 0;
    for (const e of args.edits) {
      if (!e || typeof e !== "object") continue;
      const r = replaced(str((e as { old_string?: unknown }).old_string), str((e as { new_string?: unknown }).new_string));
      additions += r.additions;
      deletions += r.deletions;
    }
    return { path, additions, deletions };
  }
  if (name === "NotebookEdit") return { path };
  return null;
}

/** The gist of a session's event log: the files its edit calls touched and its last turn's final words. */
export function codeLogGist(entries: readonly CodeLogEntry[], repoDir = ""): CodeLogGist {
  const files = new Map<string, CodeGistFile>();
  let step = "";
  let reply = "";
  let open = false;
  let ended: CodeLogGist["ended"];
  for (const { event } of entries) {
    switch (event.type) {
      case "iter_start":
        if (!open) {
          open = true;
          ended = undefined;
        }
        step = "";
        break;
      case "token":
        open = true;
        step += str((event as { content?: unknown }).content);
        break;
      case "tool_start": {
        open = true;
        const e = event as { name?: unknown; args?: unknown };
        const args = e.args && typeof e.args === "object" && !Array.isArray(e.args) ? (e.args as Record<string, unknown>) : {};
        const edit = editOf(str(e.name), args);
        if (!edit) break;
        const path = clonePath(edit.path, repoDir);
        const known = files.get(path);
        if (!known) {
          files.set(path, { path, ...(edit.additions !== undefined ? { additions: edit.additions, deletions: edit.deletions ?? 0 } : {}) });
        } else if (edit.additions !== undefined) {
          known.additions = (known.additions ?? 0) + edit.additions;
          known.deletions = (known.deletions ?? 0) + (edit.deletions ?? 0);
        }
        break;
      }
      case "done":
      case "error": {
        if (!open) break;
        open = false;
        reply = step.trim();
        step = "";
        // The runner closes a turn with `error`, a `done` marked `interrupted` (the user's next message steered it),
        // or a `done` saying "Stopped." (code/runner.ts).
        const done = event as { content?: unknown; interrupted?: unknown };
        ended = event.type === "error" ? "error" : done.interrupted === true ? "interrupted" : done.content === "Stopped." ? "stopped" : undefined;
        break;
      }
      default:
        break;
    }
  }
  // A turn still open: what its current step has said so far.
  if (open && step.trim()) reply = step.trim();
  return { files: [...files.values()], reply, open, ...(ended ? { ended } : {}) };
}
