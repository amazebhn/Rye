import { Command } from "commander";
import chalk from "chalk";
import inquirer from "inquirer";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NoteSearchHit, NotesTree } from "@rye/shared";
import { apiJson } from "../agent.js";
import { EXIT, action, ago, printJson } from "../output.js";
import { editorArgv, editorCommand, findNote, noteLabel } from "../notes.js";

/**
 * `rye note`: notes open in your own editor (docs/design/cli.md §6). The editor writes the file; the server watches
 * the vault, so the index and any open tab follow by themselves.
 */

async function tree(): Promise<NotesTree> {
  return apiJson<NotesTree>("/notes/tree");
}

/** The vault's folder, which must be on this machine for an editor to open a file in it. */
function localVault(t: NotesTree): string {
  if (!t.vault.dir || !existsSync(t.vault.dir)) {
    throw new Error(`The notes folder (${t.vault.dir || "unknown"}) isn't on this machine, so there is nothing to open in an editor here.`);
  }
  return t.vault.dir;
}

/** Hands the terminal to the editor until it exits; says whether the file changed. */
async function openInEditor(file: string, path: string, line?: number): Promise<void> {
  const editor = editorCommand(process.env, (bin) => Bun.which(bin));
  if (!editor) throw new Error("No editor found: set $EDITOR (or install nvim, nano or vi).");
  const before = statSync(file).mtimeMs;
  const proc = Bun.spawn(editorArgv(editor, file, line), { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(chalk.red(`✗ ${editor[0]} exited with ${code}.`));
    process.exit(EXIT.error);
  }
  const changed = existsSync(file) && statSync(file).mtimeMs !== before;
  console.log(chalk.dim(changed ? `Saved ${path}.` : `No changes to ${path}.`));
}

async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  try {
    const { yes } = await inquirer.prompt<{ yes: boolean }>([{ type: "confirm", name: "yes", message, default: true }]);
    return yes;
  } catch {
    return false;
  }
}

async function openNote(words: string[], opts: { new?: boolean }): Promise<void> {
  const name = words.join(" ").trim();
  if (!name) throw new Error("Which note? Give its name or path (rye note list shows them).");
  const t = await tree();
  const lookup = findNote(t, name);
  let path: string;
  if (lookup.found) {
    path = lookup.found;
  } else {
    if (!lookup.create) throw new Error(`"${name}" can't be a note's name.`);
    if (lookup.close.length) {
      console.log(chalk.dim(`No note called "${name}". Close:`));
      for (const p of lookup.close) console.log(`  ${p}`);
    }
    if (!opts.new && !(await confirm(`Create ${lookup.create}?`))) {
      if (!lookup.close.length) console.error(chalk.dim(`No note called "${name}". Add --new to create ${lookup.create}.`));
      process.exit(EXIT.error);
    }
    // Through the server, so the vault's folder is made the way the app makes it.
    const made = await apiJson<{ path?: string }>("/notes/file", { method: "POST", json: { path: lookup.create, content: "" } });
    path = made.path ?? lookup.create;
    console.log(chalk.dim(`Created ${path}.`));
  }
  const dir = localVault(lookup.found ? t : await tree());
  await openInEditor(join(dir, path), path);
}

const open = new Command("open")
  .description("Open a note in your editor ($VISUAL, $EDITOR, else nvim, nano or vi).")
  .argument("<name...>", "its name, path or alias, as a [[link]] names it")
  .option("--new", "create it if there is no such note, without asking")
  .action(action(openNote));

const list = new Command("list")
  .alias("ls")
  .description("List notes, most recently changed first.")
  .argument("[folder]", "only notes in this folder")
  .option("-n, --limit <n>", "how many", "30")
  .option("--json", "print them as JSON")
  .action(
    action(async (folder: string | undefined, opts: { limit: string; json?: boolean }) => {
      const t = await tree();
      const prefix = folder ? `${folder.replace(/^\/+|\/+$/g, "")}/` : "";
      const notes = t.notes
        .filter((n) => !prefix || n.path.toLowerCase().startsWith(prefix.toLowerCase()))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, Math.max(1, Number(opts.limit) || 30));
      if (opts.json) return printJson(notes);
      if (!t.vault.exists) {
        console.log(chalk.dim(`No notes yet. rye note <name> --new makes the first (in ${t.vault.dir}).`));
        return;
      }
      if (notes.length === 0) {
        console.log(chalk.dim(folder ? `No notes in ${folder}.` : "No notes."));
        return;
      }
      for (const n of notes) {
        const { path, title } = noteLabel(n);
        console.log(`${path}${title ? chalk.dim(` · ${title}`) : ""}${chalk.dim(` · ${ago(n.mtime)}`)}`);
      }
    }),
  );

const search = new Command("search")
  .description("Search notes: each hit with its line number.")
  .argument("<words...>")
  .option("--open", "open the first hit in your editor, at its line")
  .option("-n, --limit <n>", "how many notes", "20")
  .option("--json", "print the hits as JSON")
  .action(
    action(async (words: string[], opts: { open?: boolean; limit: string; json?: boolean }) => {
      const q = words.join(" ");
      const { hits } = await apiJson<{ hits: NoteSearchHit[] }>(`/notes/search?q=${encodeURIComponent(q)}&limit=${Math.max(1, Number(opts.limit) || 20)}`);
      if (opts.json && !opts.open) return printJson(hits);
      if (hits.length === 0) {
        console.log(chalk.dim(`No notes match "${q}".`));
        if (opts.open) process.exit(EXIT.error);
        return;
      }
      if (opts.open) {
        const first = hits[0];
        const t = await tree();
        await openInEditor(join(localVault(t), first.path), first.path, first.excerpts[0]?.line);
        return;
      }
      for (const hit of hits) {
        const { path, title } = noteLabel(hit);
        console.log(chalk.bold(path) + (title ? chalk.dim(` · ${title}`) : ""));
        for (const e of hit.excerpts) console.log(`  ${chalk.dim(String(e.line).padStart(4))}  ${e.text}`);
      }
    }),
  );

export const noteCommand = new Command("note")
  .alias("notes")
  .description("Open a note in your editor, or list and search notes (the app's Notes vault).")
  .argument("[name...]", "a note to open: its name, path or alias")
  .option("--new", "create it if there is no such note, without asking")
  .addCommand(open)
  .addCommand(list)
  .addCommand(search)
  .action(
    action(async (words: string[], opts: { new?: boolean }) => {
      if (words.length === 0) {
        noteCommand.outputHelp();
        return;
      }
      await openNote(words, opts);
    }),
  );
