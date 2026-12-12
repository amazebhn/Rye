import { basename } from "node:path";
import { isNotePath, linkCatalog, noteName, notePathForLink, resolveNoteLink, type NotesTree } from "@rye/shared";

/**
 * Notes in the terminal (docs/design/cli.md §6): finding a note by name the way a `[[link]]` finds it, and which
 * editor opens it. Plain functions, so tests check them without a vault or an editor.
 */

/** Splits `$EDITOR` like a shell would for the common cases ("code -w", `"/Applications/My Editor" --wait`). */
export function splitCommand(text: string): string[] {
  const parts: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) parts.push(m[1] ?? m[2] ?? m[3]);
  return parts;
}

/** The editor to run, as argv: `$VISUAL`, else `$EDITOR`, else nvim, nano, vi (the first on PATH); null when none is. */
export function editorCommand(env: Record<string, string | undefined>, which: (bin: string) => string | null): string[] | null {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = env[name]?.trim();
    if (value) {
      const argv = splitCommand(value);
      if (argv.length) return argv;
    }
  }
  for (const bin of ["nvim", "nano", "vi"]) {
    const path = which(bin);
    if (path) return [path];
  }
  return null;
}

/** Editors that open at a line given as `+N` before the file. */
const PLUS_LINE = /^(n?vim?|vi|nano|emacs|emacsclient|micro|kak|hx|helix|mg|joe|ne)$/;

/** argv to open `file` (at `line` when the editor takes one). */
export function editorArgv(editor: string[], file: string, line?: number): string[] {
  const bin = basename(editor[0] ?? "");
  const at = line && line > 0 && PLUS_LINE.test(bin) ? [`+${line}`] : [];
  return [...editor, ...at, file];
}

/** `found`: the note's path. Otherwise `close` (near names) and `create` (where a new one would go). */
export interface NoteLookup {
  found: string | null;
  close: string[];
  create: string | null;
}

/**
 * The note a name means: a path, a file name or an alias, as `[[name]]` resolves it (`resolveNoteLink`). Not found:
 * notes whose path holds every word of it, and the path a new note of that name would have.
 */
export function findNote(tree: Pick<NotesTree, "notes">, name: string): NoteLookup {
  const target = name.trim().replace(/^\[\[|\]\]$/g, "");
  const path = resolveNoteLink(linkCatalog(tree.notes), target, "");
  if (path && isNotePath(path)) return { found: path, close: [], create: null };
  const words = target.toLowerCase().split(/[\s/_-]+/).filter(Boolean);
  const close = tree.notes
    .filter((n) => {
      const hay = `${n.path} ${n.title} ${(n.aliases ?? []).join(" ")}`.toLowerCase();
      return words.length > 0 && words.every((w) => hay.includes(w));
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 8)
    .map((n) => n.path);
  return { found: null, close, create: notePathForLink(target) };
}

/** A note as the tree lists it: its path, and its title when that says more than the file name. */
export function noteLabel(note: { path: string; title: string }): { path: string; title: string | null } {
  return { path: note.path, title: note.title && note.title !== noteName(note.path) ? note.title : null };
}
