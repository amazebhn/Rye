import { Command } from "commander";
import chalk from "chalk";
import inquirer from "inquirer";
import type { SOP } from "@rye/shared";
import { apiJson } from "../agent.js";
import { action, printJson } from "../output.js";

/**
 * Read-mostly access to the SOPs the server keeps (`/sop/`). Writing and editing an SOP happens in the web app
 * (or by asking Rye in a chat), where the AI editor and drafts live.
 */

/** An SOP named by its id (as `rye sop list` shows it) or by words of its title. */
export async function findSop(ref: string): Promise<SOP> {
  const sops = await apiJson<SOP[]>("/sop/");
  const byId = /^\d+$/.test(ref.trim()) ? sops.find((s) => s.id === Number(ref.trim())) : undefined;
  if (byId) return byId;
  const words = ref.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = sops.filter((s) => words.every((w) => s.title.toLowerCase().includes(w)));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`No SOP with the id or title "${ref}". See rye sop list.`);
  throw new Error(`"${ref}" matches ${matches.length} SOPs (${matches.map((s) => `${s.id} ${s.title}`).join("; ")}). Use the id.`);
}

function row(sop: SOP): void {
  const tags = sop.tags.length ? chalk.dim(` [${sop.tags.join(", ")}]`) : "";
  console.log(`  ${chalk.cyan(String(sop.id).padStart(4))}  ${chalk.bold(sop.title)}${tags}`);
  if (sop.description) console.log(`        ${chalk.dim(sop.description)}`);
}

export const sopCommand = new Command("sop").description(
  "List, read, search and delete the SOPs (runbooks) Rye follows. Write and edit them in the web app, or ask Rye in a chat.",
);

sopCommand
  .command("list")
  .description("List every SOP with its id")
  .option("--json", "print them as JSON")
  .action(
    action(async (opts: { json?: boolean }) => {
      const sops = await apiJson<SOP[]>("/sop/");
      if (opts.json) return printJson(sops);
      if (sops.length === 0) {
        console.log(chalk.dim("\nNo SOPs yet. Create one in the web app (SOPs → New SOP), or ask Rye in a chat to write one.\n"));
        return;
      }
      console.log(chalk.bold(`\nSOPs (${sops.length})\n`));
      for (const sop of sops) row(sop);
      console.log();
    }),
  );

sopCommand
  .command("view <id-or-title...>")
  .description("Print an SOP, by its id or words of its title")
  .option("--json", "print it as JSON")
  .action(
    action(async (ref: string[], opts: { json?: boolean }) => {
      const sop = await apiJson<SOP>(`/sop/${(await findSop(ref.join(" "))).id}`);
      if (opts.json) return printJson(sop);
      console.log(chalk.bold(`\n${sop.title}`));
      const meta = [`id ${sop.id}`, sop.updated_at ? `updated ${sop.updated_at.slice(0, 10)}` : "", sop.tags.length ? `tags: ${sop.tags.join(", ")}` : ""];
      console.log(chalk.dim(meta.filter(Boolean).join(" · ")));
      if (sop.description) console.log(chalk.dim(sop.description));
      console.log();
      console.log(sop.content);
      if (sop.steps.length > 0 && !sop.content.trim()) {
        console.log(chalk.bold("\nSteps:"));
        sop.steps.forEach((step, i) => console.log(`  ${chalk.cyan(`${i + 1}.`)} ${step}`));
      }
      console.log();
    }),
  );

sopCommand
  .command("search <query...>")
  .description("Find SOPs by meaning and words (the search the agent uses)")
  .option("--json", "print them as JSON")
  .action(
    action(async (query: string[], opts: { json?: boolean }) => {
      const q = query.join(" ");
      const results = await apiJson<SOP[]>(`/sop/search?q=${encodeURIComponent(q)}`);
      if (opts.json) return printJson(results);
      if (results.length === 0) {
        console.log(chalk.dim(`\nNo SOPs found for "${q}".\n`));
        return;
      }
      console.log(chalk.bold(`\nSOPs for "${q}", best first\n`));
      for (const sop of results) row(sop);
      console.log();
    }),
  );

sopCommand
  .command("delete <id-or-title...>")
  .description("Delete an SOP (asks first unless --yes)")
  .option("-y, --yes", "don't ask for confirmation")
  .action(
    action(async (ref: string[], opts: { yes?: boolean }) => {
      const sop = await findSop(ref.join(" "));
      if (!opts.yes) {
        if (!process.stdin.isTTY) throw new Error("Not a terminal: pass --yes to delete without asking.");
        let ok = false;
        try {
          ({ ok } = await inquirer.prompt<{ ok: boolean }>([
            { type: "confirm", name: "ok", message: `Delete the SOP "${sop.title}" (id ${sop.id})?`, default: false },
          ]));
        } catch (err) {
          if (!(err instanceof Error && err.name === "ExitPromptError")) throw err;
        }
        if (!ok) return void console.log(chalk.dim("Kept."));
      }
      await apiJson(`/sop/${sop.id}`, { method: "DELETE" });
      console.log(chalk.green(`✓ Deleted the SOP "${sop.title}"`));
    }),
  );
